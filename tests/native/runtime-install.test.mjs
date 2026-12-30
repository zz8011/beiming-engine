// B 路线构建安装目录端到端测试，cargo 与 bun 使用本地替身。
// 主题样式表 engine/cli/template/theme.css：源码里缺失时在 cargo build 之前拒绝；暂存后的 sha256 写进构建清单 themeSha256，
// 装好之后缺文件 / 被篡改 / 清单缺字段都过不了 resolveRuntime。
// resolveRuntime 与 hash 子命令给安装目录里的文件算 sha256 时只认普通文件（管道 / 目录 / 设备 / 末级符号链接一律拒收且不卡住，
// 按 exit 3 的环境错误报出），清单字段畸形（例如自带非函数 toString 的对象）报清单错 exit 3，而不是 TypeError exit 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  INSTALL_MARK,
  MAX_TEXT_FILE_BYTES,
  REPO_ROOT,
  assertReplaceable,
  binaryFileName,
  buildRuntime,
  bundleLibName,
  hashOptionalRuntimeFile,
  hashSdkTree,
  loadLock,
  platformKey,
  readRegularTextFile,
  resolveRuntime,
  sha256RegularFile,
} from '../../engine/native/runtime.mjs';
import { THEME_ASSET } from '../../engine/native/runtime-assets.mjs';
import { r3dRender, runtimeExecutable } from '../../engine/render/native.mjs';
import { EXIT, cleanupAll, getWarnings, offCleanup, onCleanup, spawnStream } from '../../engine/native/cli.mjs';

const ENTRY = fileURLToPath(new URL('../../engine/native/runtime.mjs', import.meta.url));
const sha = buf => createHash('sha256').update(buf).digest('hex');

test('assertReplaceable 与 buildRuntime：非空非标记目录拒绝覆盖（exit 2）；端到端模拟构建跳过失效链接并在仓外跑 bun install', async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-build-'));
  try {
    // 构造小型临时 git 仓库，含 packages/r3d/Cargo.toml、sdk/{r3d,react/js,react/tw} 及一条指向不存在路径的失效符号链接
    const repo = join(work, 'repo');
    mkdirSync(join(repo, 'engine/native'), { recursive: true });
    mkdirSync(join(repo, 'packages/r3d/sdk/r3d/bench/bevy/passes'), { recursive: true });
    mkdirSync(join(repo, 'packages/r3d/sdk/react/js'), { recursive: true });
    mkdirSync(join(repo, 'packages/r3d/sdk/react/tw'), { recursive: true });
    writeFileSync(join(repo, 'packages/r3d/Cargo.toml'), '[workspace]\n');
    writeFileSync(join(repo, 'packages/r3d/sdk/tsconfig.base.json'), '{"compilerOptions":{}}\n');
    writeFileSync(join(repo, 'packages/r3d/sdk/r3d/package.json'), '{"name":"beiming-r3d"}\n');
    writeFileSync(join(repo, 'packages/r3d/sdk/react/js/package.json'), '{"name":"react-js"}\n');
    writeFileSync(join(repo, 'packages/r3d/sdk/react/tw/package.json'), '{"name":"react-tw"}\n');
    if (process.platform !== 'win32') {
      symlinkSync('../../../../../no/such/media', join(repo, 'packages/r3d/sdk/r3d/bench/bevy/passes/media'));
    }
    mkdirSync(join(repo, 'packages/r3d/engine/cli/template'), { recursive: true });
    writeFileSync(join(repo, 'packages/r3d/engine/cli/template/theme.css'), ':root { --brand: red; }');
    spawnSync('git', ['init', '-q'], { cwd: repo, timeout: 30000 });
    writeFileSync(join(repo, 'engine/native/runtime.lock.json'), JSON.stringify({
      schemaVersion: 2,
      sourceDir: 'packages/r3d',
      binaryName: 'beiming-r3d',
      version: '0.1.0-checkout',
      sourceTree: '0'.repeat(40),
    }, null, 2) + '\n');

    // --dest 保护：非空且无标记拒绝覆盖
    const userDir = join(work, 'user-files');
    mkdirSync(userDir);
    writeFileSync(join(userDir, 'KEEP.txt'), '别删');
    await assert.rejects(assertReplaceable(userDir), e => e.exitCode === EXIT.USAGE && e.code === 'usage.dest-not-empty');
    assert.equal(readFileSync(join(userDir, 'KEEP.txt'), 'utf8'), '别删');
    await assertReplaceable(join(work, 'not-yet'));

    const targetDir = join(work, 'cargo-target');
    const destDir = join(work, 'out-rt');
    const bunCalls = [];
    const mockRun = (cmd, args, opts) => {
      if (cmd === 'cargo') return { status: 0, stdout: 'cargo 1.0.0\n', stderr: '' };
      if (cmd === 'bun') return { status: 0, stdout: '1.4.5\n', stderr: '' };
      if (cmd.endsWith(binaryFileName())) return { status: 0, stdout: '0.1.0-checkout\n', stderr: '' };
      return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
    };
    const mockSpawn = async (cmd, args, opts) => {
      if (cmd === 'cargo') {
        assert.equal(opts.cwd, join(repo, 'packages/r3d'));
        assert.ok(args.includes('--no-default-features'));
        const relOut = join(targetDir, 'release');
        mkdirSync(relOut, { recursive: true });
        writeFileSync(join(relOut, binaryFileName()), '#!/bin/sh\necho 0.1.0-checkout\n');
        writeFileSync(join(relOut, bundleLibName()), 'mock-bundle-dylib');
        return { code: 0, signal: null, stdout: '', stderr: '' };
      }
      if (cmd === 'bun') {
        assert.deepEqual(args, ['install', '--frozen-lockfile'], 'bun install 要按 bun.lock 原样安装，不得改写锁');
        assert.equal(opts.cwd.startsWith(repo), false, '绝不能在仓内 packages/r3d/ 运行 bun install');
        bunCalls.push(opts.cwd);
        mkdirSync(join(opts.cwd, 'node_modules'), { recursive: true });
        return { code: 0, signal: null, stdout: '', stderr: '' };
      }
      throw new Error(`unexpected spawn ${cmd}`);
    };

    // bun 低于 1.4 读不了 lockfileVersion 2：构建前就拒绝（exit 3），不启动 cargo、不建目录
    const oldBun = (cmd, args, opts) => (cmd === 'bun' ? { status: 0, stdout: '1.3.11\n', stderr: '' } : mockRun(cmd, args, opts));
    await assert.rejects(
      buildRuntime({ root: repo, dest: destDir, targetDir, run: oldBun, spawnFn: mockSpawn }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.missing-program' && /1\.4/.test(e.message),
    );
    assert.equal(existsSync(destDir), false, 'bun 太旧时不得创建安装目录');

    // 源码里缺主题样式表 engine/cli/template/theme.css（或它不是普通文件）：必须在耗时的 cargo build 之前就拒绝（exit 3），
    // 不启动 cargo build、不建安装目录——不留一个装完才在运行时读样式表失败的运行时
    let cargoBuilds = 0;
    const countingSpawn = async (cmd, args, opts) => {
      if (cmd === 'cargo') cargoBuilds++;
      return mockSpawn(cmd, args, opts);
    };
    const srcTheme = join(repo, 'packages/r3d/engine/cli/template/theme.css');
    const srcThemeBody = readFileSync(srcTheme, 'utf8');
    const missingTheme = () => assert.rejects(
      buildRuntime({ root: repo, dest: destDir, targetDir, run: mockRun, spawnFn: countingSpawn }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.no-source' && /theme\.css/.test(e.message),
    );
    rmSync(srcTheme);
    await missingTheme();
    mkdirSync(srcTheme);
    await missingTheme();
    rmSync(srcTheme, { recursive: true });
    writeFileSync(srcTheme, srcThemeBody);
    assert.equal(cargoBuilds, 0, '缺主题样式表时不得启动 cargo build');
    assert.equal(existsSync(destDir), false, '缺主题样式表时不得创建安装目录');

    const res = await buildRuntime({
      root: repo,
      dest: destDir,
      targetDir,
      updateLock: true,
      run: mockRun,
      spawnFn: mockSpawn,
    });

    const installedTheme = join(destDir, 'share/beiming_r3d/engine/cli/template/theme.css');
    assert.equal(readFileSync(installedTheme, 'utf8'), ':root { --brand: red; }');
    const themeSha = createHash('sha256').update(readFileSync(installedTheme)).digest('hex');
    assert.equal(res.themeSha256, themeSha, 'build 结果要回报暂存后主题样式表的 sha256');
    const manifestFile = join(destDir, INSTALL_MARK);
    const manifestBody = readFileSync(manifestFile, 'utf8');
    assert.equal(JSON.parse(manifestBody).themeSha256, themeSha, '构建清单要记录 themeSha256');
    assert.equal(res.lockUpdated, true);
    assert.equal(res.version, '0.1.0-checkout');
    assert.equal(bunCalls.length, 3, '应在暂存目录的 r3d、react/js、react/tw 各执行一次 bun install');
    assert.equal(existsSync(join(repo, 'packages/r3d/sdk/r3d/node_modules')), false, '仓库内 packages/r3d 不得被写入 node_modules');
    assert.equal(existsSync(join(destDir, 'share/beiming_r3d/sdk/r3d/bench')), false, '复制 SDK 时跳过 bench/（避免失效链接）');
    assert.equal(existsSync(join(destDir, INSTALL_MARK)), true);
    assert.equal(readdirSync(work).some(f => f.includes('.part-')), false, '成功后不得残留 .part 临时目录');

    // 刷新后的锁文件与构建产物可以直接通过 resolveRuntime 校验
    const updatedLock = JSON.parse(readFileSync(join(repo, 'engine/native/runtime.lock.json'), 'utf8'));
    assert.equal(updatedLock.sourceTree, res.sourceTree);
    const verified = await resolveRuntime({ env: { R3D_BIN: res.exe }, root: repo });
    assert.equal(verified.verified, true);
    assert.equal(verified.binarySha256, res.binarySha256);
    assert.equal(verified.bundleSha256, res.bundleSha256);
    assert.equal(verified.sdkSha256, res.sdkSha256);
    assert.equal(verified.themeSha256, themeSha);

    // 装好之后主题缺文件 / 被篡改，或清单缺 themeSha256（旧清单）→ resolveRuntime 一律拒收（exit 3，env.runtime-hash）
    const rejectsTheme = () => assert.rejects(
      resolveRuntime({ env: { R3D_BIN: res.exe }, root: repo }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-hash',
    );
    rmSync(installedTheme);
    await rejectsTheme();
    mkdirSync(installedTheme);
    await rejectsTheme();
    rmSync(installedTheme, { recursive: true });
    writeFileSync(installedTheme, ':root { --brand: blue; }');
    await rejectsTheme();
    writeFileSync(installedTheme, ':root { --brand: red; }');
    const { themeSha256: dropped, ...legacyMeta } = JSON.parse(manifestBody);
    assert.equal(dropped, themeSha);
    writeFileSync(manifestFile, JSON.stringify(legacyMeta, null, 2) + '\n');
    await rejectsTheme();
    writeFileSync(manifestFile, manifestBody);
    assert.equal((await resolveRuntime({ env: { R3D_BIN: res.exe }, root: repo })).themeSha256, themeSha, '恢复后必须重新通过校验');

    // 已有构建目录在后续 bun install 失败时必须保持原样且不残留 .part 目录
    const failSpawn = async (cmd, args, opts) => {
      if (cmd === 'cargo') return { code: 0, signal: null, stdout: '', stderr: '' };
      if (cmd === 'bun') return { code: 1, signal: null, stdout: '', stderr: 'simulated bun failure' };
      throw new Error(`unexpected ${cmd}`);
    };
    await assert.rejects(
      buildRuntime({ root: repo, dest: destDir, targetDir, run: mockRun, spawnFn: failSpawn }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.bun-install',
    );
    assert.equal(existsSync(join(destDir, INSTALL_MARK)), true, '失败后旧构建目录必须原样保留');
    assert.equal(readdirSync(work).some(f => f.includes('.part-')), false, '失败后不得残留 .part 临时目录');

    // 刚编出的运行时能报版本、却打不了最小片子的包（如主包名与 SDK 目录对不上）→ 撤回这次安装（exit 1），旧构建目录原样放回
    const bundleCalls = [];
    const cannotBundle = (cmd, args, opts) => {
      if (!cmd.endsWith(binaryFileName()) || args[0] !== 'bundle') return mockRun(cmd, args, opts);
      bundleCalls.push({ cmd, args, env: opts.env, film: readFileSync(args[1], 'utf8') });
      return { status: 1, stdout: '', stderr: "REFUSED  couldn't bundle probe.tsx: Could not resolve '../r3d/prelude'" };
    };
    const cannotBundleError = e => e.exitCode === EXIT.FAIL && e.code === 'failure.runtime-bundle' && /Could not resolve/.test(e.message);
    await assert.rejects(
      buildRuntime({ root: repo, dest: destDir, targetDir, run: cannotBundle, spawnFn: mockSpawn }),
      cannotBundleError,
    );
    assert.equal(bundleCalls.length, 1, '装好之后必须用它真打一次包');
    // Windows 上目录里有文件被占用就改不了名（发版演练里 Windows 构建就栽在这）：真打包要在改名之后、对装好的那份跑，不碰暂存目录
    assert.ok(bundleCalls[0].cmd.startsWith(destDir), `真打包要用装好的运行时（${destDir} 下），实际 ${bundleCalls[0].cmd}`);
    assert.equal(bundleCalls[0].cmd.includes('.part-'), false, '真打包不得用暂存目录里的运行时');
    assert.ok(bundleCalls[0].args.includes('--composition-bundle'));
    assert.equal(bundleCalls[0].env.BEIMING_R3D_BUNDLE_CACHE, '0', '探针要关掉运行时的打包缓存：每次真打包，不写使用者的缓存');
    assert.match(bundleCalls[0].film, /from 'beiming-r3d'/, '探针片要引主包');
    assert.match(bundleCalls[0].film, /from 'beiming-r3d\/light'/, '探针片要引主包的子路径');
    assert.equal(readFileSync(manifestFile, 'utf8'), manifestBody, '打不了包时旧构建目录必须原样放回（构建清单没变）');
    assert.equal(readdirSync(work).some(f => f.includes('.part-') || f.includes('.old-')), false, '打不了包时不得残留 .part / .old 临时目录');

    // 目标目录原本没有：撤回后不留任何东西
    const freshDest = join(work, 'fresh-rt');
    await assert.rejects(
      buildRuntime({ root: repo, dest: freshDest, targetDir, run: cannotBundle, spawnFn: mockSpawn }),
      cannotBundleError,
    );
    assert.equal(existsSync(freshDest), false, '打不了包且原本没有旧目录时，不得留下装了一半的运行时');
    assert.equal(readdirSync(work).some(f => f.includes('.part-') || f.includes('.old-')), false, '不得残留 .part / .old 临时目录');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// 手工搭一套最小的已安装运行时（落盘布局与 build 一致），专测 resolveRuntime 给文件算哈希时的守卫
function makeInstalledRuntime(work, { sourceTree = 'a'.repeat(40), version = '0.1.0-checkout' } = {}) {
  const prefix = join(work, 'rt');
  const binDir = join(prefix, 'bin');
  const shareDir = join(prefix, 'share', 'beiming_r3d');
  const sdkSrc = join(shareDir, 'sdk', 'r3d', 'src');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(sdkSrc, { recursive: true });
  writeFileSync(join(sdkSrc, 'index.ts'), 'export const ok = true;\n');
  const exe = join(binDir, binaryFileName());
  writeFileSync(exe, '#!/bin/sh\necho usage\n');
  chmodSync(exe, 0o755);
  const libFile = join(binDir, bundleLibName());
  writeFileSync(libFile, 'fake-bundle-lib');
  writeFileSync(join(shareDir, 'VERSION'), `${version}\n`);
  const themeFile = join(shareDir, THEME_ASSET);
  mkdirSync(dirname(themeFile), { recursive: true });
  writeFileSync(themeFile, ':root { --brand: red; }\n');
  const manifest = {
    schemaVersion: 2,
    sourceDir: 'packages/r3d',
    sourceTree,
    version,
    platform: platformKey(),
    binaryName: 'beiming-r3d',
    bundleLibName: bundleLibName(),
    binarySha256: sha(readFileSync(exe)),
    bundleSha256: sha(readFileSync(libFile)),
    sdkSha256: hashSdkTree(join(shareDir, 'sdk')),
    themeSha256: sha(readFileSync(themeFile)),
    builtAt: '2026-12-07T00:00:00.000Z',
  };
  const manifestBody = JSON.stringify(manifest, null, 2) + '\n';
  const manifestPath = join(prefix, INSTALL_MARK);
  writeFileSync(manifestPath, manifestBody);
  const lock = { schemaVersion: 2, sourceDir: 'packages/r3d', binaryName: 'beiming-r3d', version, sourceTree };
  return { prefix, exe, libFile, themeFile, themeBody: ':root { --brand: red; }\n', manifest, manifestBody, manifestPath, lock };
}

test('哈希守卫：只给普通文件算 sha256（管道 / 目录 / 设备 / 末级符号链接一律 exit 3 且不卡住），清单字段畸形报清单错而不是 TypeError', { timeout: 30_000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-hash-'));
  try {
    const f = makeInstalledRuntime(work);
    const resolve = (env = { R3D_BIN: f.exe }) => resolveRuntime({ env, lock: f.lock, sourceTree: f.manifest.sourceTree });
    const runtimeHashRejected = note => assert.rejects(resolve(), e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-hash', note);

    // 基线：必须相对一个能通过的夹具，否则「全部拒收」毫无意义
    assert.equal((await resolve()).verified, true);

    if (process.platform !== 'win32') {
      // 直接单测守卫函数：普通文件算得对；目录、没有写端的管道、设备、符号链接（含失效链接）全部拒收
      assert.equal(await sha256RegularFile(f.themeFile), f.manifest.themeSha256);
      const fifo = join(work, 'pipe');
      execFileSync('mkfifo', ['-m', '600', fifo]);
      const twin = join(work, 'twin.css');
      writeFileSync(twin, f.themeBody);
      const link = join(work, 'link.css');
      const dangling = join(work, 'dangling.css');
      symlinkSync(twin, link);
      symlinkSync(join(work, 'no-such-target'), dangling);
      for (const bad of [work, fifo, '/dev/null', '/dev/zero', link, dangling]) {
        await assert.rejects(sha256RegularFile(bad), /普通文件|符号链接/, `${bad} 不是普通文件`);
      }

      // theme.css 换成内容完全相同的符号链接：哈希本会对得上，仍按符号链接拒收；换回普通文件后恢复通过
      rmSync(f.themeFile);
      symlinkSync(twin, f.themeFile);
      await runtimeHashRejected('theme.css 是符号链接');
      assert.equal(existsSync(twin), true, '拒收符号链接不得动它指向的文件');
      // theme.css 换成没有写端的管道：阻塞打开会永远卡在 open，必须在 fstat 处立刻拒收
      rmSync(f.themeFile);
      execFileSync('mkfifo', ['-m', '600', f.themeFile]);
      await runtimeHashRejected('theme.css 是管道');
      rmSync(f.themeFile);
      writeFileSync(f.themeFile, f.themeBody);
      // 配套动态库换成符号链接（指向内容完全相同的普通文件）或没有写端的管道：同样拒收
      writeFileSync(join(work, 'twin-lib'), 'fake-bundle-lib');
      rmSync(f.libFile);
      symlinkSync(join(work, 'twin-lib'), f.libFile);
      await runtimeHashRejected('动态库是符号链接');
      rmSync(f.libFile);
      execFileSync('mkfifo', ['-m', '600', f.libFile]);
      await runtimeHashRejected('动态库是管道');
      rmSync(f.libFile);
      writeFileSync(f.libFile, 'fake-bundle-lib');
      assert.equal((await resolve()).verified, true, '恢复成普通文件后必须重新通过校验');

      // VERSION 换成指向同文本普通文件的符号链接：版本文本对得上也不行，resolveRuntime 必须按 env.bad-runtime 拒收；
      // 命令行 status / status --json 同样是 exit 3 的规范错误，而不是先 verified 再对 VERSION 抛裸 Error（exit 1 / failure.internal）
      // 单独目录再搭一套：命令行 status 用仓库真实锁文件核对，夹具的源码树哈希与版本必须与锁一致
      const liveLock = await loadLock();
      const s = makeInstalledRuntime(join(work, 'live'), { sourceTree: liveLock.sourceTree, version: liveLock.version });
      const versionFile = join(s.prefix, 'share', 'beiming_r3d', 'VERSION');
      const twinVersion = join(work, 'twin-VERSION');
      const resolveS = () => resolveRuntime({ env: { R3D_BIN: s.exe }, lock: s.lock, sourceTree: s.manifest.sourceTree });
      const versionBody = readFileSync(versionFile);
      writeFileSync(twinVersion, versionBody);
      rmSync(versionFile);
      symlinkSync(twinVersion, versionFile);
      await assert.rejects(resolveS(), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime', 'VERSION 是符号链接');
      assert.equal(existsSync(twinVersion), true, '拒收符号链接不得动它指向的文件');
      for (const args of [['status'], ['status', '--json']]) {
        const bad = spawnSync(process.execPath, [ENTRY, ...args], {
          encoding: 'utf8', env: { ...process.env, R3D_BIN: s.exe }, cwd: REPO_ROOT, timeout: 60000,
        });
        assert.equal(bad.status, EXIT.ENV, `${args.join(' ')}：${bad.stderr}`);
        assert.match(bad.stderr, /^错误\[env\.bad-runtime\]/m);
        assert.doesNotMatch(bad.stderr, /failure\.internal|TypeError/);
        if (args.includes('--json')) {
          const envelope = JSON.parse(bad.stdout);
          assert.equal(envelope.exitCode, EXIT.ENV);
          assert.equal(envelope.error.code, 'env.bad-runtime');
        }
      }
      // VERSION 换成没有写端的管道：同样不卡在 open，按 env.bad-runtime 拒收
      rmSync(versionFile);
      execFileSync('mkfifo', ['-m', '600', versionFile]);
      await assert.rejects(resolveS(), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime', 'VERSION 是管道');
      rmSync(versionFile);
      writeFileSync(versionFile, versionBody);
      const restored = await resolveS();
      assert.equal(restored.verified, true, 'VERSION 恢复成普通文件后必须重新通过校验');
      assert.equal(restored.versionSha256, sha(versionBody), 'VERSION 哈希来自 resolveRuntime 的同一次受检读取');

      // R3D_BIN 本身指向管道：不能卡住，按 env.bad-runtime 拒绝
      const fifoBin = join(dirname(f.exe), 'pipe-bin');
      execFileSync('mkfifo', ['-m', '755', fifoBin]);
      await assert.rejects(resolve({ R3D_BIN: fifoBin }), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime');
      // hash 子命令顺带打印的哈希走同一套守卫：规范的 env.bad-runtime（exit 3），不是裸 Error
      const hashed = spawnSync(process.execPath, [ENTRY, 'hash'], {
        encoding: 'utf8', env: { ...process.env, R3D_BIN: fifoBin }, cwd: REPO_ROOT, timeout: 60000,
      });
      assert.equal(hashed.status, EXIT.ENV, hashed.stderr);
      assert.match(hashed.stderr, /^错误\[env\.bad-runtime\]/m);
    }

    // 清单字段是自带非函数 toString 的畸形对象：要报清单错 exit 3 并把原值写进文案，而不是 TypeError exit 1
    for (const [field, code] of [
      ['themeSha256', 'env.runtime-hash'],
      ['binarySha256', 'env.runtime-hash'],
      ['bundleSha256', 'env.runtime-hash'],
      ['bundleLibName', 'env.runtime-hash'],
      ['sdkSha256', 'env.runtime-hash'],
      ['sourceTree', 'env.runtime-stale'],
    ]) {
      writeFileSync(f.manifestPath, JSON.stringify({ ...f.manifest, [field]: { toString: 5 } }, null, 2) + '\n');
      await assert.rejects(resolve(), e => e.exitCode === EXIT.ENV && e.code === code && /toString/.test(e.message), `清单 ${field} 畸形`);
    }
    writeFileSync(f.manifestPath, f.manifestBody);
    assert.equal((await resolve()).verified, true, '清单恢复后必须重新通过校验');

    // 命令行同样：清单 themeSha256 畸形 → status exit 3（env.runtime-hash），stderr 是规范的错误行而不是 TypeError 堆栈
    const lock = await loadLock();
    const g = makeInstalledRuntime(work, { sourceTree: lock.sourceTree, version: lock.version });
    writeFileSync(g.manifestPath, JSON.stringify({ ...g.manifest, themeSha256: { toString: 5 } }, null, 2) + '\n');
    const st = spawnSync(process.execPath, [ENTRY, 'status'], {
      encoding: 'utf8', env: { ...process.env, R3D_BIN: g.exe }, cwd: REPO_ROOT, timeout: 60000,
    });
    assert.equal(st.status, EXIT.ENV, st.stderr);
    assert.match(st.stderr, /^错误\[env\.runtime-hash\].*toString/m);
    assert.doesNotMatch(st.stderr, /TypeError/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('有界文本读取与悬空符号链接 Fail-Closed：超限 VERSION 拒绝，hash 子命令区分真实缺失与悬空链接', async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-bound-'));
  try {
    const liveLock = await loadLock();
    const f = makeInstalledRuntime(work, { sourceTree: liveLock.sourceTree, version: liveLock.version });
    const versionFile = join(f.prefix, 'share', 'beiming_r3d', 'VERSION');
    const origVersion = readFileSync(versionFile);

    // 1. readRegularTextFile 边界：恰好等于上限通过，超出 1 字节 Fail-Closed 拒收，非法 maxBytes 抛 RangeError
    const exactFile = join(work, 'exact.txt');
    const exactContent = `${liveLock.version}\n${' '.repeat(MAX_TEXT_FILE_BYTES - liveLock.version.length - 1)}`;
    writeFileSync(exactFile, exactContent);
    const exactRead = await readRegularTextFile(exactFile);
    assert.equal(exactRead.text, liveLock.version);
    assert.equal(exactRead.sha256, sha(exactContent));

    const overFile = join(work, 'over.txt');
    writeFileSync(overFile, `${exactContent}x`);
    await assert.rejects(readRegularTextFile(overFile), /大小上限|上限/);
    await assert.rejects(readRegularTextFile(exactFile, { maxBytes: 8 }), /大小上限|上限/);
    await assert.rejects(readRegularTextFile(exactFile, { maxBytes: -1 }), RangeError);

    // 2. VERSION 超过字节上限时，resolveRuntime 与 status --json 均按 env.bad-runtime（exit 3）拒收，恢复后重新通过
    writeFileSync(versionFile, Buffer.alloc(MAX_TEXT_FILE_BYTES + 1, 0x20));
    await assert.rejects(
      resolveRuntime({ env: { R3D_BIN: f.exe }, lock: f.lock, sourceTree: f.manifest.sourceTree }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime',
    );
    const bigStatus = spawnSync(process.execPath, [ENTRY, 'status', '--json'], {
      encoding: 'utf8', env: { ...process.env, R3D_BIN: f.exe }, cwd: REPO_ROOT, timeout: 60000,
    });
    assert.equal(bigStatus.status, EXIT.ENV, bigStatus.stderr);
    assert.equal(JSON.parse(bigStatus.stdout).error.code, 'env.bad-runtime');
    writeFileSync(versionFile, origVersion);
    assert.equal((await resolveRuntime({ env: { R3D_BIN: f.exe }, lock: f.lock, sourceTree: f.manifest.sourceTree })).verified, true);

    // 3. hashOptionalRuntimeFile 跨平台确定性断言：ENOENT 返回 null，符号链接与非 ENOENT 错误均按 env.bad-runtime 拒收
    assert.equal(
      await hashOptionalRuntimeFile(versionFile, '版本声明', {
        lstatFn: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
      }),
      null,
    );
    await assert.rejects(
      hashOptionalRuntimeFile(versionFile, '版本声明', {
        lstatFn: async () => ({ isSymbolicLink: () => true }),
      }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime',
    );
    await assert.rejects(
      hashOptionalRuntimeFile(versionFile, '版本声明', {
        lstatFn: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
      }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime',
    );

    // 4. hash 子命令端到端：VERSION 真实缺失返回 versionSha256: null；换成悬空符号链接时必须 exit 3（env.bad-runtime）
    rmSync(versionFile);
    const missingHash = spawnSync(process.execPath, [ENTRY, 'hash', '--json'], {
      encoding: 'utf8', env: { ...process.env, R3D_BIN: f.exe }, cwd: REPO_ROOT, timeout: 60000,
    });
    assert.equal(missingHash.status, 0, missingHash.stderr);
    const missingPayload = JSON.parse(missingHash.stdout);
    assert.equal(missingPayload.data.versionSha256, null);
    assert.equal(missingPayload.data.binarySha256, f.manifest.binarySha256);

    let createdDangling = false;
    try {
      symlinkSync(join(work, 'non-existent-version-target'), versionFile);
      createdDangling = true;
    } catch (e) {
      if (process.platform !== 'win32' || (e?.code !== 'EPERM' && e?.code !== 'EACCES')) throw e;
    }
    if (createdDangling) {
      assert.equal(existsSync(versionFile), false, '悬空符号链接下 existsSync 为 false，必须靠 lstat 检出');
      const danglingHash = spawnSync(process.execPath, [ENTRY, 'hash', '--json'], {
        encoding: 'utf8', env: { ...process.env, R3D_BIN: f.exe }, cwd: REPO_ROOT, timeout: 60000,
      });
      assert.equal(danglingHash.status, EXIT.ENV, danglingHash.stderr);
      assert.match(danglingHash.stderr, /^错误\[env\.bad-runtime\]/m);
      assert.equal(JSON.parse(danglingHash.stdout).error.code, 'env.bad-runtime');
      rmSync(versionFile);
    }

    writeFileSync(versionFile, origVersion);
    const okHash = spawnSync(process.execPath, [ENTRY, 'hash', '--json'], {
      encoding: 'utf8', env: { ...process.env, R3D_BIN: f.exe }, cwd: REPO_ROOT, timeout: 60000,
    });
    assert.equal(okHash.status, 0, okHash.stderr);
    assert.equal(JSON.parse(okHash.stdout).data.versionSha256, sha(origVersion));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('r3dRender 执行目标绑定 rt.real 且 R3D_BIN 符号链接策略统一 Fail-Closed', async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-real-'));
  try {
    const realBin = join(work, 'managed', 'bin', binaryFileName());
    const linkBin = join(work, 'alias-bin');
    assert.equal(runtimeExecutable({ exe: linkBin, real: realBin }), realBin);
    const badRuntime = { code: 'env.bad-runtime', message: /rt\.real/ };
    for (const runtime of [{ exe: '/bin/echo' }, undefined, { real: null }, { real: '' }, { real: '  ' }, { real: 42 }]) {
      assert.throws(() => runtimeExecutable(runtime), badRuntime);
    }

    const seenBins = [];
    const mockSpawn = async (bin) => {
      seenBins.push(bin);
      return { code: 0, signal: null, stdout: '', stderr: '' };
    };
    await r3dRender({ exe: linkBin, real: realBin }, { dir: work }, ['render', 'film.tsx'], {
      label: 'mock-real', logFile: join(work, 'r1.log'), timeoutMs: 5000, env: {}, spawnFn: mockSpawn,
    });
    await assert.rejects(r3dRender({ exe: '/bin/echo' }, { dir: work }, ['render', 'film.tsx'], {
      label: 'mock-missing-real', logFile: join(work, 'r2.log'), timeoutMs: 5000, env: {}, spawnFn: mockSpawn,
    }), badRuntime);
    assert.deepEqual(seenBins, [realBin]);

    // 渲染程序只在日志里提一句缺字、照样返回 0：不能当成画好了
    const said = "no font has {c:?} (U+{:04X}), so it draws as a missing glyph";
    assert.ok(readFileSync(join(REPO_ROOT, 'packages/r3d/systems/fonts/src/lib.rs'), 'utf8').includes(said), '渲染程序改了这句话，native.mjs 里认它的地方要一起改');
    await assert.rejects(r3dRender({ real: realBin }, { dir: work }, ['render', 'film.tsx'], {
      label: '原生渲染', logFile: join(work, 'r3.log'), timeoutMs: 5000, env: {},
      spawnFn: async (bin, args, { onLine }) => {
        for (const c of '试帧') onLine(`WARN beiming_r3d_sys_fonts: beiming_r3d-page: ${said.replace('{c:?}', `'${c}'`).replace('{:04X}', c.codePointAt(0).toString(16).toUpperCase())} (install a CJK font)`);
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    }), { exitCode: EXIT.CONTRACT, message: /没有字体能画「试帧」，画面上会变成方框/ });
    // 渲染程序的提醒要传到出片的人那里：同一句只说一次，它渲完自查的那几条不重复说
    const { notes } = await r3dRender({ real: realBin }, { dir: work }, ['render', 'film.tsx'], {
      label: '原生渲染', logFile: join(work, 'r5.log'), timeoutMs: 5000, env: {},
      spawnFn: async (bin, args, { onLine }) => {
        for (const l of ['WARN  model hat: attach.to "nobody" names no model', 'beiming_r3d: frame 3: the 3D: model a.glb: no node', 'beiming_r3d: frame 4: the 3D: model a.glb: no node',
          'WARN  render out/n.mp4  0.0 s  floats: a floats', 'beiming_r3d: physics baked: 3 bodies', 'beiming_r3d: warn  font-missing: font "X" not found: drawn in Y', 'beiming_r3d: note  clips  frames 0-9  a, b: a passes into b', '2026-12-30T03:10:32Z  WARN bevy_core_pipeline: MSAA is off']) onLine(l);
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    });
    assert.deepEqual(notes, ['model hat: attach.to "nobody" names no model', 'model a.glb: no node', 'font-missing: font "X" not found: drawn in Y']);
    // SVG 里的 <text> 由 usvg 排，说法不同；看不见的连接符、选择符、空格不算缺字
    const usvg = f => readFileSync(join(REPO_ROOT, 'packages/r3d/vendor/usvg/src/text', f), 'utf8');
    assert.ok(usvg('layout.rs').includes('No fonts with a {}/U+{:X} character were found.') && usvg('mod.rs').includes("No match for '{}' font-family."), 'usvg 改了这两句话，native.mjs 里认它的地方要一起改');
    const svg = line => r3dRender({ real: realBin }, { dir: work }, ['render', 'film.tsx'], {
      label: '原生渲染', logFile: join(work, 'r4.log'), timeoutMs: 5000, env: {},
      spawnFn: async (bin, args, { onLine }) => { onLine(`WARN usvg::text: ${line}`); return { code: 0, signal: null, stdout: '', stderr: '' }; },
    });
    const lacks = c => svg(`No fonts with a ${c}/U+${c.codePointAt(0).toString(16).toUpperCase()} character were found.`);
    await assert.rejects(lacks('试'), { exitCode: EXIT.CONTRACT, message: /没有字体能画「试」/ });
    for (const c of ['\u200d', '\ufe0f', '\u3000', '\u202f', '\t']) await lacks(c);
    await assert.rejects(svg("No match for '没有的字体' font-family."), { exitCode: EXIT.CONTRACT, message: /没有这款字体（没有的字体）.*宽度是 0/ });

    // 2. resolveRuntime 与 hash 子命令对有效链接、悬空链接、循环链接、非普通目标与越界链接保持统一策略
    if (process.platform !== 'win32') {
      const liveLock = await loadLock();
      const f = makeInstalledRuntime(work, { sourceTree: liveLock.sourceTree, version: liveLock.version });
      const canonExe = realpathSync(f.exe);

      const validLink = join(work, 'r3d-valid-link');
      symlinkSync(f.exe, validLink);
      const resolved = await resolveRuntime({ env: { R3D_BIN: validLink }, lock: f.lock, sourceTree: f.manifest.sourceTree });
      assert.equal(resolved.verified, true);
      assert.equal(resolved.exe, validLink);
      assert.equal(resolved.real, canonExe);
      assert.equal(runtimeExecutable(resolved), canonExe);

      const validHash = spawnSync(process.execPath, [ENTRY, 'hash', '--json'], {
        encoding: 'utf8', env: { ...process.env, R3D_BIN: validLink }, cwd: REPO_ROOT, timeout: 60000,
      });
      assert.equal(validHash.status, 0, validHash.stderr);
      const validHashData = JSON.parse(validHash.stdout).data;
      assert.equal(validHashData.real, canonExe);
      assert.equal(validHashData.binarySha256, f.manifest.binarySha256);

      const danglingLink = join(work, 'r3d-dangling');
      symlinkSync(join(work, 'no-such-target'), danglingLink);
      const loopA = join(work, 'r3d-loop-a');
      const loopB = join(work, 'r3d-loop-b');
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      const dirLink = join(work, 'r3d-dir-link');
      symlinkSync(work, dirLink);

      for (const badBin of [danglingLink, loopA, dirLink, work]) {
        await assert.rejects(
          resolveRuntime({ env: { R3D_BIN: badBin }, lock: f.lock, sourceTree: f.manifest.sourceTree }),
          e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime',
          `resolveRuntime 必须拒绝 ${badBin}`,
        );
        const badHash = spawnSync(process.execPath, [ENTRY, 'hash', '--json'], {
          encoding: 'utf8', env: { ...process.env, R3D_BIN: badBin }, cwd: REPO_ROOT, timeout: 60000,
        });
        assert.equal(badHash.status, EXIT.ENV, `hash 必须拒绝 ${badBin}：${badHash.stderr}`);
        assert.equal(JSON.parse(badHash.stdout).error.code, 'env.bad-runtime');
      }

      // 越界链接：指向受管安装目录外的同名内容可执行文件，因目标所在目录无合法清单而 Fail-Closed
      const outsideDir = join(work, 'outside');
      mkdirSync(outsideDir, { recursive: true });
      const outsideBin = join(outsideDir, binaryFileName());
      writeFileSync(outsideBin, readFileSync(f.exe));
      chmodSync(outsideBin, 0o755);
      const escapedLink = join(dirname(f.exe), 'escaped-link');
      symlinkSync(outsideBin, escapedLink);
      await assert.rejects(
        resolveRuntime({ env: { R3D_BIN: escapedLink }, lock: f.lock, sourceTree: f.manifest.sourceTree }),
        e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime',
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('readRegularTextFile 流式增长超限：fstat 大小合法但分块读取超过 maxBytes 时必须拒收并关闭句柄', async () => {
  function makeChunkedOpener(reportedSize, parts) {
    const state = { closed: false, reads: 0 };
    let idx = 0;
    const openFn = async () => ({
      st: { size: reportedSize, isFile: () => true },
      handle: {
        async read(buf, offset, length) {
          state.reads++;
          if (idx >= parts.length || length <= 0) return { bytesRead: 0, buffer: buf };
          const chunk = Buffer.from(parts[idx++]);
          const n = Math.min(chunk.length, length);
          chunk.copy(buf, offset, 0, n);
          return { bytesRead: n, buffer: buf };
        },
        async close() { state.closed = true; },
      },
    });
    return { openFn, state };
  }

  // 分块总字节 17 > maxBytes(16)，而 fstat.size = 8 <= 16，直接命中循环内流式上限守卫
  const overflow = makeChunkedOpener(8, ['0.1.0-ch', 'eckout\n ', 'X']);
  await assert.rejects(
    readRegularTextFile('/virtual/VERSION', { maxBytes: 16, openFn: overflow.openFn }),
    /文本文件读取字节超过上限（> 16 字节）/,
  );
  assert.equal(overflow.state.closed, true, '超限拒收后必须关闭文件句柄');
  assert.equal(overflow.state.reads, 3);

  // 分块总字节恰好等于 maxBytes(16) 时允许通过，文本与 sha256 与拼接结果一致
  const exact = makeChunkedOpener(4, ['0.1.0-', 'checko', 'ut\n ']);
  const res = await readRegularTextFile('/virtual/VERSION', { maxBytes: 16, openFn: exact.openFn });
  assert.equal(res.text, '0.1.0-checkout');
  assert.equal(res.sha256, sha('0.1.0-checkout\n '));
  assert.equal(exact.state.closed, true, '读取完成后必须关闭文件句柄');
});

function createBuildFixture(work) {
  const repo = join(work, 'repo');
  mkdirSync(join(repo, 'engine/native'), { recursive: true });
  mkdirSync(join(repo, 'packages/r3d/sdk/r3d'), { recursive: true });
  mkdirSync(join(repo, 'packages/r3d/sdk/react/js'), { recursive: true });
  mkdirSync(join(repo, 'packages/r3d/sdk/react/tw'), { recursive: true });
  mkdirSync(join(repo, 'packages/r3d/engine/cli/template'), { recursive: true });
  writeFileSync(join(repo, 'packages/r3d/Cargo.toml'), '[workspace]\n');
  writeFileSync(join(repo, 'packages/r3d/sdk/tsconfig.base.json'), '{"compilerOptions":{}}\n');
  writeFileSync(join(repo, 'packages/r3d/sdk/r3d/package.json'), '{"name":"beiming-r3d"}\n');
  writeFileSync(join(repo, 'packages/r3d/sdk/react/js/package.json'), '{"name":"react-js"}\n');
  writeFileSync(join(repo, 'packages/r3d/sdk/react/tw/package.json'), '{"name":"react-tw"}\n');
  writeFileSync(join(repo, 'packages/r3d/engine/cli/template/theme.css'), ':root { --brand: red; }');
  spawnSync('git', ['init', '-q'], { cwd: repo, timeout: 30000 });
  writeFileSync(join(repo, 'engine/native/runtime.lock.json'), JSON.stringify({
    schemaVersion: 2,
    sourceDir: 'packages/r3d',
    binaryName: 'beiming-r3d',
    version: '0.1.0-checkout',
    sourceTree: '0'.repeat(40),
  }, null, 2) + '\n');

  const targetDir = join(work, 'cargo-target');
  const destDir = join(work, 'out-rt');
  let buildSeq = 0;
  const mockRun = (cmd, args, opts) => {
    if (cmd === 'cargo') return { status: 0, stdout: 'cargo 1.0.0\n', stderr: '' };
    if (cmd === 'bun') return { status: 0, stdout: '1.4.5\n', stderr: '' };
    if (cmd.endsWith(binaryFileName()) && args[0] === '--version') {
      return { status: 0, stdout: `0.1.0-build-${buildSeq}\n`, stderr: '' };
    }
    if (cmd.endsWith(binaryFileName()) && args[0] === 'bundle') {
      return { status: 0, stdout: '', stderr: '' };
    }
    return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
  };
  const mockSpawn = async (cmd, args, opts) => {
    if (cmd === 'cargo') {
      buildSeq++;
      const relOut = join(targetDir, 'release');
      mkdirSync(relOut, { recursive: true });
      writeFileSync(join(relOut, binaryFileName()), `#!/bin/sh\necho 0.1.0-build-${buildSeq}\n`);
      writeFileSync(join(relOut, bundleLibName()), `mock-bundle-dylib-${buildSeq}`);
      return { code: 0, signal: null, stdout: '', stderr: '' };
    }
    if (cmd === 'bun') {
      mkdirSync(join(opts.cwd, 'node_modules'), { recursive: true });
      return { code: 0, signal: null, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected spawn ${cmd}`);
  };
  const makeBundleFailRun = (msg = "REFUSED  couldn't bundle probe.tsx: Could not resolve '../r3d/prelude'") => (cmd, args, opts) => {
    if (cmd.endsWith(binaryFileName()) && args[0] === 'bundle') {
      return { status: 1, stdout: '', stderr: msg };
    }
    return mockRun(cmd, args, opts);
  };
  return { repo, targetDir, destDir, mockRun, mockSpawn, makeBundleFailRun };
}

test('P1-1 回滚原子性：禁止先原地 rm dest；瞬态锁有限重试恢复旧安装；耗尽重试或非瞬态错必 warn 且抛出完整上下文', { timeout: 30_000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-rollback-'));
  try {
    const f = createBuildFixture(work);
    const manifestFile = join(f.destDir, INSTALL_MARK);
    const baseOpts = { root: f.repo, dest: f.destDir, targetDir: f.targetDir, spawnFn: f.mockSpawn, renameRetries: 2, renameRetryDelayMs: 0 };

    // 先完成一次有效安装作为基线旧运行时
    await buildRuntime({ ...baseOpts, run: f.mockRun });
    const oldManifest = readFileSync(manifestFile, 'utf8');
    const oldVersion = JSON.parse(oldManifest).version;

    // 1. 瞬态锁重试成功：移走 dest 先遇 EPERM/EBUSY，恢复 backup 先遇 EACCES；断言从未对 dest 执行 rm，且旧清单完好无残留
    {
      const events = [];
      let moveAttempts = 0;
      let restoreAttempts = 0;
      const lockedRename = async (src, dst) => {
        if (src === f.destDir && dst.includes('.failed-')) {
          moveAttempts++;
          events.push(`move-failed#${moveAttempts}`);
          if (moveAttempts === 1) throw Object.assign(new Error('locked'), { code: 'EPERM' });
          if (moveAttempts === 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        } else if (src.includes('.old-') && dst === f.destDir) {
          restoreAttempts++;
          events.push(`restore-backup#${restoreAttempts}`);
          if (restoreAttempts === 1) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        }
        return rename(src, dst);
      };
      const trackingRm = async (target, opts) => {
        events.push(`rm:${target}`);
        assert.notEqual(target, f.destDir, '回滚严禁先原地 rm(resolvedDest)');
        if (target.includes('.failed-')) {
          assert.ok(existsSync(manifestFile) && readFileSync(manifestFile, 'utf8') === oldManifest, '必须在旧备份恢复成功后再清理 failedDir');
          assert.equal(opts.maxRetries, 2);
        }
        return rm(target, opts);
      };
      await assert.rejects(
        buildRuntime({ ...baseOpts, run: f.makeBundleFailRun(), renameFn: lockedRename, rmFn: trackingRm }),
        e => e.exitCode === EXIT.FAIL && e.code === 'failure.runtime-bundle',
      );
      assert.equal(moveAttempts, 3);
      assert.equal(restoreAttempts, 2);
      assert.equal(readFileSync(manifestFile, 'utf8'), oldManifest);
      assert.equal(JSON.parse(readFileSync(manifestFile, 'utf8')).version, oldVersion);
      assert.equal(readdirSync(work).some(n => n.includes('.old-') || n.includes('.part-') || n.includes('.failed-')), false);
      const idxRestore = events.lastIndexOf(`restore-backup#${restoreAttempts}`);
      const idxRmFailed = events.findIndex(ev => ev.startsWith('rm:') && ev.includes('.failed-'));
      assert.ok(idxRestore >= 0 && idxRmFailed > idxRestore, `清理 failedDir 须在恢复 backup 之后：${events.join(', ')}`);
    }

    // 2. 恢复成功后清理 failedDir 仍失败：发出明确 warn，保留已恢复旧安装且不掩盖原 probeErr
    {
      const warnStart = getWarnings().length;
      let failedTarget = null;
      const rmFailOnFailedDir = async (target, opts) => {
        assert.notEqual(target, f.destDir, '回滚严禁先原地 rm(resolvedDest)');
        if (target.includes('.failed-')) {
          failedTarget = target;
          throw Object.assign(new Error('still busy'), { code: 'EBUSY' });
        }
        return rm(target, opts);
      };
      await assert.rejects(
        buildRuntime({ ...baseOpts, run: f.makeBundleFailRun(), rmFn: rmFailOnFailedDir }),
        e => e.exitCode === EXIT.FAIL && e.code === 'failure.runtime-bundle',
      );
      assert.ok(failedTarget, '应尝试清理 failedDir');
      assert.equal(readFileSync(manifestFile, 'utf8'), oldManifest);
      const newWarnings = getWarnings().slice(warnStart);
      assert.ok(newWarnings.some(w => w.includes(failedTarget)), `清理 failedDir 失败必须 warn 路径：${newWarnings.join(' | ')}`);
      rmSync(failedTarget, { recursive: true, force: true });
    }

    // 3. 移走 dest 持续 EPERM 耗尽重试：不静默吞错、必 warn、抛出含 dest 与 backup 精确位置且保留 probeErr cause 的错误
    {
      const warnStart = getWarnings().length;
      let moveAttempts = 0;
      let backupPath = null;
      const failMoveRename = async (src, dst) => {
        if (src === f.destDir && dst.includes('.old-')) backupPath = dst;
        if (src === f.destDir && dst.includes('.failed-')) {
          moveAttempts++;
          throw Object.assign(new Error('persistent lock'), { code: 'EPERM' });
        }
        return rename(src, dst);
      };
      const noDestRm = async (target, opts) => {
        assert.notEqual(target, f.destDir, '移走失败后仍严禁原地 rm(resolvedDest)');
        return rm(target, opts);
      };
      let caught = null;
      try {
        await buildRuntime({ ...baseOpts, run: f.makeBundleFailRun(), renameFn: failMoveRename, rmFn: noDestRm });
      } catch (e) {
        caught = e;
      }
      assert.ok(caught, '移走 dest 耗尽重试必须抛错');
      assert.equal(moveAttempts, 3, 'renameRetries=2 时最多尝试 3 次（1+2）');
      assert.equal(caught.code, 'failure.runtime-rollback');
      assert.ok(caught.message.includes(f.destDir), '错误须包含失败目标路径');
      assert.ok(caught.message.includes(backupPath), '错误须包含 backup 精确位置');
      assert.ok(caught.cause?.code === 'failure.runtime-bundle', '须保留原 probeErr 作为 cause');
      assert.ok(existsSync(backupPath), '旧备份不得被误删');
      const newWarnings = getWarnings().slice(warnStart);
      assert.ok(newWarnings.some(w => w.includes(f.destDir) && w.includes(backupPath)), '必须调用 warn 输出 dest 与 backup 路径');
      // 还原基线供下一步继续
      rmSync(f.destDir, { recursive: true, force: true });
      await rename(backupPath, f.destDir);
    }

    // 4. 恢复 backup 持续 EPERM 耗尽重试：不静默吞错、必 warn、保留 backup 与 failedDir
    {
      const warnStart = getWarnings().length;
      let restoreAttempts = 0;
      let backupPath = null;
      let failedPath = null;
      const failRestoreRename = async (src, dst) => {
        if (src === f.destDir && dst.includes('.old-')) backupPath = dst;
        if (src === f.destDir && dst.includes('.failed-')) failedPath = dst;
        if (src.includes('.old-') && dst === f.destDir) {
          restoreAttempts++;
          throw Object.assign(new Error('restore locked'), { code: 'EPERM' });
        }
        return rename(src, dst);
      };
      let caught = null;
      try {
        await buildRuntime({ ...baseOpts, run: f.makeBundleFailRun(), renameFn: failRestoreRename });
      } catch (e) {
        caught = e;
      }
      assert.ok(caught, '恢复 backup 耗尽重试必须抛错');
      assert.equal(restoreAttempts, 3);
      assert.equal(caught.code, 'failure.runtime-rollback');
      assert.ok(caught.message.includes(failedPath) && caught.message.includes(backupPath));
      assert.ok(caught.cause?.code === 'failure.runtime-bundle');
      assert.ok(existsSync(backupPath) && existsSync(failedPath), '恢复失败时不得删除 backup 或 failedDir');
      const newWarnings = getWarnings().slice(warnStart);
      assert.ok(newWarnings.some(w => w.includes(failedPath) && w.includes(backupPath)));
      rmSync(failedPath, { recursive: true, force: true });
      await rename(backupPath, f.destDir);
    }

    // 5. 非瞬态错误（如 EXDEV）必须立即失败，不做无意义重试
    {
      let moveAttempts = 0;
      let backupPath = null;
      const exdevRename = async (src, dst) => {
        if (src === f.destDir && dst.includes('.old-')) backupPath = dst;
        if (src === f.destDir && dst.includes('.failed-')) {
          moveAttempts++;
          throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
        }
        return rename(src, dst);
      };
      await assert.rejects(
        buildRuntime({ ...baseOpts, run: f.makeBundleFailRun(), renameFn: exdevRename }),
        e => e.code === 'failure.runtime-rollback' && /EXDEV/.test(e.message),
      );
      assert.equal(moveAttempts, 1, '非瞬态错误不得重试');
      rmSync(f.destDir, { recursive: true, force: true });
      await rename(backupPath, f.destDir);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('P1-2 状态感知 onCleanup：探针中断原子回滚、替换前中断恢复备份、校验后中断清备份、完成后幂等且无重入竞态', { timeout: 30_000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-cleanup-'));
  try {
    const f = createBuildFixture(work);
    const manifestFile = join(f.destDir, INSTALL_MARK);
    const baseOpts = { root: f.repo, dest: f.destDir, targetDir: f.targetDir, spawnFn: f.mockSpawn, renameRetries: 2, renameRetryDelayMs: 0 };

    // 基线旧安装
    await buildRuntime({ ...baseOpts, run: f.mockRun });
    const oldManifest = readFileSync(manifestFile, 'utf8');

    // 1. 探针窗口（swapped）内触发 cleanupAll（模拟 SIGINT/SIGTERM）：未校验新构建移走，旧 backup 原子恢复，无 .old-* 残留
    {
      const rmTargets = [];
      const interruptDuringProbe = (cmd, args, opts) => {
        if (cmd.endsWith(binaryFileName()) && args[0] === 'bundle') {
          return cleanupAll().then(() => ({ status: 0, stdout: '', stderr: '' }));
        }
        return f.mockRun(cmd, args, opts);
      };
      await assert.rejects(
        buildRuntime({
          ...baseOpts,
          run: interruptDuringProbe,
          rmFn: async (target, opts) => { rmTargets.push(target); return rm(target, opts); },
        }),
        e => e.exitCode === EXIT.FAIL && e.code === 'failure.runtime-interrupted',
      );
      assert.equal(readFileSync(manifestFile, 'utf8'), oldManifest, '探针窗口中断后旧安装必须原子恢复');
      assert.equal(rmTargets.includes(f.destDir), false, '中断回滚严禁原地 rm(resolvedDest)');
      assert.equal(readdirSync(work).some(n => n.includes('.old-') || n.includes('.part-') || n.includes('.failed-')), false);
    }

    // 2. backed_up 阶段（backup 已创建，staging -> dest 失败）并发触发 cleanupAll：串行等待临界区结束后恢复旧 backup 并清理 staging
    {
      let pendingCleanup = null;
      const interruptDuringSwap = async (src, dst) => {
        if (src.includes('.part-') && dst === f.destDir) {
          // 模拟事件循环顶层并发到达的信号，不可在 runTransition 临界区内同步 await 自身 inFlight 造成死锁
          pendingCleanup = cleanupAll();
          await Promise.resolve();
          throw Object.assign(new Error('interrupted swap'), { code: 'EINTR' });
        }
        return rename(src, dst);
      };
      await assert.rejects(
        buildRuntime({ ...baseOpts, run: f.mockRun, renameFn: interruptDuringSwap }),
        e => e.code === 'EINTR',
      );
      assert.ok(pendingCleanup, '应已在换名窗口触发并发 cleanup');
      await pendingCleanup;
      assert.equal(readFileSync(manifestFile, 'utf8'), oldManifest, '替换前中断必须恢复旧安装');
      assert.equal(readdirSync(work).some(n => n.includes('.old-') || n.includes('.part-')), false);
    }

    // 3. verified 阶段（探针已通过，backup 尚未清理完）并发触发 cleanupAll：保留已校验新构建，清理残留 backup
    {
      let backupRmCalls = 0;
      let pendingCleanup = null;
      const interruptDuringBackupRm = async (target, opts) => {
        if (target.includes('.old-')) {
          backupRmCalls++;
          // 模拟来自事件循环顶层的并发 SIGINT，不可在同条调用链上 await 自身 inFlight 造成死锁
          pendingCleanup = cleanupAll();
          await Promise.resolve();
        }
        return rm(target, opts);
      };
      const upgraded = await buildRuntime({ ...baseOpts, run: f.mockRun, rmFn: interruptDuringBackupRm });
      assert.ok(pendingCleanup, '应已在 backup 清理窗口触发并发 cleanup');
      await pendingCleanup;
      const upgradedManifest = readFileSync(manifestFile, 'utf8');
      assert.equal(JSON.parse(upgradedManifest).version, upgraded.version);
      assert.notEqual(upgradedManifest, oldManifest, '探针通过后中断必须保留新构建');
      assert.equal(backupRmCalls, 1, 'backup 清理应只执行一次，不竞态重入');
      assert.equal(readdirSync(work).some(n => n.includes('.old-') || n.includes('.part-')), false);
    }

    // 4. 正常成功完成后再次触发 cleanup（包括直接调用捕获的回调）：幂等无副作用，不误删有效 resolvedDest
    {
      const latestManifest = readFileSync(manifestFile, 'utf8');
      const captured = [];
      let renamesAfterDone = 0;
      let rmsAfterDone = 0;
      let finished = false;
      const spyRename = async (src, dst) => { if (finished) renamesAfterDone++; return rename(src, dst); };
      const spyRm = async (target, opts) => { if (finished) rmsAfterDone++; return rm(target, opts); };
      await buildRuntime({
        ...baseOpts,
        run: f.mockRun,
        renameFn: spyRename,
        rmFn: spyRm,
        onCleanupFn: fn => { captured.push(fn); return fn; },
        offCleanupFn: () => {},
      });
      finished = true;
      const afterSuccessManifest = readFileSync(manifestFile, 'utf8');
      assert.notEqual(afterSuccessManifest, latestManifest);
      for (const fn of captured) { await fn(); await fn(); }
      await cleanupAll();
      assert.equal(renamesAfterDone, 0);
      assert.equal(rmsAfterDone, 0);
      assert.equal(readFileSync(manifestFile, 'utf8'), afterSuccessManifest, '成功后重复触发 cleanup 不得动有效安装');
    }

    // 5. 正常回滚完成后再次触发 cleanup + 回滚进行中并发重入 cleanup：幂等、零重复 rename
    {
      const stableManifest = readFileSync(manifestFile, 'utf8');
      const captured = [];
      let moveCalls = 0;
      let restoreCalls = 0;
      let concurrentCleanup = null;
      const spyRename = async (src, dst) => {
        if (src === f.destDir && dst.includes('.failed-')) {
          moveCalls++;
          const moved = await rename(src, dst);
          if (!concurrentCleanup) {
            // 在正常回滚进行中并发重入触发 cleanup：须等待进行中事务，不发起第二次 rename
            concurrentCleanup = Promise.all(captured.map(fn => fn()));
            await Promise.resolve();
          }
          return moved;
        }
        if (src.includes('.old-') && dst === f.destDir) restoreCalls++;
        return rename(src, dst);
      };
      await assert.rejects(
        buildRuntime({
          ...baseOpts,
          run: f.makeBundleFailRun(),
          renameFn: spyRename,
          onCleanupFn: fn => { captured.push(fn); return fn; },
          offCleanupFn: () => {},
        }),
        e => e.exitCode === EXIT.FAIL && e.code === 'failure.runtime-bundle',
      );
      assert.ok(concurrentCleanup, '应已触发并发重入 cleanup');
      await concurrentCleanup;
      assert.equal(moveCalls, 1, '并发重入不得触发第二次移走 dest');
      assert.equal(restoreCalls, 1, '并发重入不得触发第二次恢复 backup');
      for (const fn of captured) await fn();
      assert.equal(moveCalls, 1);
      assert.equal(restoreCalls, 1);
      assert.equal(readFileSync(manifestFile, 'utf8'), stableManifest, '回滚完成后重复触发 cleanup 不得破坏已恢复旧安装');
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('C3 P1-1 真实子进程信号中断（SIGTERM/SIGINT）：生产默认 spawnStream 可中断、杀探针进程树无孤儿、回滚旧安装且零残留', { timeout: 60_000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-sig-e2e-'));
  const livePids = new Set();
  const createdProbeDirs = new Set();
  const isPidAlive = pid => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const readLinuxProcState = pid => {
    if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen < 0) return null;
      return stat.slice(rparen + 1).trim().split(/\s+/)[0] || null;
    } catch {
      return null;
    }
  };
  const hasLiveMemberInGroup = pgid => {
    if (process.platform !== 'linux') return true;
    try {
      for (const name of readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        let stat;
        try { stat = readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }
        const rparen = stat.lastIndexOf(')');
        if (rparen < 0) continue;
        const fields = stat.slice(rparen + 1).trim().split(/\s+/);
        if (fields.length >= 3 && Number(fields[2]) === pgid && !['Z', 'X', 'x'].includes(fields[0])) return true;
      }
      return false;
    } catch {
      return true;
    }
  };
  const assertPidTerminated = (pid, msg) => {
    try {
      process.kill(pid, 0);
    } catch (e) {
      assert.equal(e?.code, 'ESRCH', msg);
      return;
    }
    const st = readLinuxProcState(pid);
    assert.ok(st === 'Z' || st === 'X' || st === 'x', `${msg}（仍存活且非僵尸态：state=${st}）`);
  };
  const assertGroupTerminated = (pgid, msg) => {
    try {
      process.kill(-pgid, 0);
    } catch (e) {
      assert.equal(e?.code, 'ESRCH', msg);
      return;
    }
    assert.equal(hasLiveMemberInGroup(pgid), false, `${msg}（进程组 ${pgid} 仍有非僵尸活进程）`);
  };
  try {
    // 1. 跨平台契约检查：生产默认（未覆写 run）下，assertRuntimeBundles 必须走异步 spawnFn（quiet: true, timeoutMs: 120000）
    {
      const f = createBuildFixture(join(work, 'default-spawn'));
      const manifestFile = join(f.destDir, INSTALL_MARK);
      const seenProbeSpawns = [];
      const fakeBinDir = join(work, 'default-spawn-bin');
      mkdirSync(fakeBinDir, { recursive: true });
      const shimEnv = { ...process.env };
      if (process.platform !== 'win32') {
        writeFileSync(join(fakeBinDir, 'cargo'), '#!/bin/sh\necho cargo 1.0.0\n');
        writeFileSync(join(fakeBinDir, 'bun'), '#!/bin/sh\necho 1.4.5\n');
        chmodSync(join(fakeBinDir, 'cargo'), 0o755);
        chmodSync(join(fakeBinDir, 'bun'), 0o755);
        shimEnv.PATH = `${fakeBinDir}:${process.env.PATH || ''}`;
        const spySpawn = async (cmd, args, opts) => {
          if (cmd.endsWith(binaryFileName()) && args[0] === 'bundle') {
            seenProbeSpawns.push({ cmd, args, opts });
            return { code: 0, signal: null, stdout: '', stderr: '' };
          }
          return f.mockSpawn(cmd, args, opts);
        };
        await buildRuntime({ root: f.repo, dest: f.destDir, targetDir: f.targetDir, env: shimEnv, spawnFn: spySpawn });
        assert.equal(seenProbeSpawns.length, 1, '默认路径下 assertRuntimeBundles 必须走 spawnFn 而非同步 runQuick');
        assert.equal(seenProbeSpawns[0].opts.quiet, true);
        assert.equal(seenProbeSpawns[0].opts.timeoutMs, 120000);
        assert.ok(existsSync(manifestFile));
      }
    }

    // 2. POSIX 真实子进程 SIGTERM / SIGINT 端到端中断：零 mock，直接走生产默认 runQuick + spawnStream + bind(ctx)
    //    SIGTERM 用例让孙进程显式忽略 SIGTERM（探针直接子进程正常响应 SIGTERM 提前关闭），验证宽限期后升级 SIGKILL 并等到进程组 ESRCH；
    //    SIGINT 用例让孙进程正常响应 SIGTERM，验证整个进程组在 cleanup 回调执行前即彻底回收（直接 ESRCH，无轮询遮掩）。
    if (process.platform !== 'win32') {
      const cliUrl = new URL('../../engine/native/cli.mjs', import.meta.url).href;
      const runtimeUrl = new URL('../../engine/native/runtime.mjs', import.meta.url).href;
      const foundationCliUrl = new URL('../../core/foundation/cli.mjs', import.meta.url).href;

      for (const [sigName, expectedExit, expectedCode, ignoreTermInGrandchild] of [
        ['SIGTERM', EXIT.SIGTERM, 'signal.sigterm', true],
        ['SIGINT', EXIT.SIGINT, 'signal.sigint', false],
      ]) {
        const caseDir = join(work, sigName.toLowerCase());
        mkdirSync(caseDir, { recursive: true });
        const f = createBuildFixture(caseDir);
        const manifestFile = join(f.destDir, INSTALL_MARK);
        // 先安装一份有效的旧运行时作为回滚基线
        await buildRuntime({ root: f.repo, dest: f.destDir, targetDir: f.targetDir, run: f.mockRun, spawnFn: f.mockSpawn });
        const oldManifest = readFileSync(manifestFile, 'utf8');

        const fakeBin = join(caseDir, 'fake-bin');
        mkdirSync(fakeBin, { recursive: true });
        const readyFile = join(caseDir, 'probe-ready.json');
        const gcReadyFile = join(caseDir, 'grandchild-ready.pid');
        const cleanupSnapFile = join(caseDir, 'cleanup-snap.json');
        // 孙进程脚本：先安装（或保持默认）SIGTERM 处理，再原子写入 gcReadyFile 宣告已就绪，然后阻塞等待被整组终止
        const gcScript = [
          ignoreTermInGrandchild ? "process.on('SIGTERM', () => {});" : '',
          "const fs = require('node:fs');",
          'const out = process.env.BEIMING_TEST_GC_READY_FILE;',
          "fs.writeFileSync(out + '.tmp', String(process.pid));",
          "fs.renameSync(out + '.tmp', out);",
          'setInterval(() => {}, 60000);',
        ].join(' ');
        // 真实探针脚本：收到 bundle 时拉起孙进程，等孙进程写完 gcReadyFile 后再写 readyFile 并阻塞，模拟 120s 探针窗口
        const probeJs = `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const { existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
if (process.argv[2] === '--version') {
  console.log('0.1.0-signal-unverified');
  process.exit(0);
}
if (process.argv[2] === 'bundle') {
  const gcReady = process.env.BEIMING_TEST_GC_READY_FILE;
  const gc = spawn(process.execPath, ['-e', ${JSON.stringify(gcScript)}], {
    stdio: 'ignore',
    env: { ...process.env, BEIMING_TEST_GC_READY_FILE: gcReady },
  });
  const timer = setInterval(() => {
    if (!existsSync(gcReady)) return;
    clearInterval(timer);
    const ready = process.env.BEIMING_TEST_READY_FILE;
    const tmp = ready + '.tmp';
    writeFileSync(tmp, JSON.stringify({
      pid: process.pid,
      grandchildPid: Number(readFileSync(gcReady, 'utf8').trim()) || gc.pid,
      probeDir: process.cwd(),
    }));
    renameSync(tmp, ready);
  }, 20);
  setInterval(() => {}, 60000);
}
`;
        const cargoShim = join(fakeBin, 'cargo');
        writeFileSync(cargoShim, `#!/usr/bin/env node
const { chmodSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
if (process.argv[2] === '--version') { console.log('cargo 1.0.0'); process.exit(0); }
const tdIdx = process.argv.indexOf('--target-dir');
const td = tdIdx >= 0 ? process.argv[tdIdx + 1] : '';
const out = join(td, 'release');
mkdirSync(out, { recursive: true });
const bin = join(out, ${JSON.stringify(binaryFileName())});
writeFileSync(bin, ${JSON.stringify(probeJs)});
chmodSync(bin, 0o755);
writeFileSync(join(out, ${JSON.stringify(bundleLibName())}), 'signal-bundle-lib');
process.exit(0);
`);
        const bunShim = join(fakeBin, 'bun');
        writeFileSync(bunShim, `#!/usr/bin/env node
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
if (process.argv[2] === '--version') { console.log('1.4.5'); process.exit(0); }
mkdirSync(join(process.cwd(), 'node_modules'), { recursive: true });
process.exit(0);
`);
        chmodSync(cargoShim, 0o755);
        chmodSync(bunShim, 0o755);

        const runner = join(caseDir, 'runner.mjs');
        writeFileSync(runner, `
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { bind, exitWith, onCleanup } from ${JSON.stringify(cliUrl)};
import { buildRuntime } from ${JSON.stringify(runtimeUrl)};
import { defineCommand, runCli } from ${JSON.stringify(foundationCliUrl)};
const probeErrCode = pid => {
  try { process.kill(pid, 0); return null; } catch (e) { return e?.code || 'ERR'; }
};
const readProcState = pid => {
  if (process.platform !== 'linux') return null;
  try {
    const s = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const i = s.lastIndexOf(')');
    return i >= 0 ? (s.slice(i + 1).trim().split(/\\s+/)[0] || null) : null;
  } catch { return null; }
};
const pgidHasLive = pgid => {
  if (process.platform !== 'linux') return true;
  try {
    for (const name of readdirSync('/proc')) {
      if (!/^\\d+$/.test(name)) continue;
      let s;
      try { s = readFileSync('/proc/' + name + '/stat', 'utf8'); } catch { continue; }
      const i = s.lastIndexOf(')');
      if (i < 0) continue;
      const f = s.slice(i + 1).trim().split(/\\s+/);
      if (f.length >= 3 && Number(f[2]) === pgid && !['Z', 'X', 'x'].includes(f[0])) return true;
    }
    return false;
  } catch { return true; }
};
const command = defineCommand({
  name: 'test:runtime-build-signal',
  summary: 'signal interruption e2e',
  async run(ctx) {
    bind(ctx);
    onCleanup(({ allExited }) => {
      const ready = ${JSON.stringify(readyFile)};
      if (!existsSync(ready)) return;
      const { pid, grandchildPid } = JSON.parse(readFileSync(ready, 'utf8'));
      writeFileSync(${JSON.stringify(cleanupSnapFile)}, JSON.stringify({
        allExited,
        probeErr: probeErrCode(pid),
        grandchildErr: probeErrCode(grandchildPid),
        grandchildState: readProcState(grandchildPid),
        pgidErr: probeErrCode(-pid),
        pgidHasLive: pgidHasLive(pid),
      }));
    });
    const data = await buildRuntime({
      root: ${JSON.stringify(f.repo)},
      dest: ${JSON.stringify(f.destDir)},
      targetDir: ${JSON.stringify(f.targetDir)},
    });
    return { data };
  },
});
await exitWith(runCli(command));
`);

        const child = spawn(process.execPath, [runner, '--json'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH || ''}`,
            BEIMING_TEST_READY_FILE: readyFile,
            BEIMING_TEST_GC_READY_FILE: gcReadyFile,
          },
        });
        if (child.pid) livePids.add(child.pid);
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        let exited = null;
        const exitPromise = new Promise(resolve => {
          child.once('close', (code, signal) => {
            exited = { code, signal };
            resolve(exited);
          });
        });

        // 等待真实探针及其孙进程双双就绪并进入阻塞窗口（上限 20s，提前退出立即报错）
        const readyDeadline = Date.now() + 20_000;
        while (!existsSync(readyFile) && !exited && Date.now() < readyDeadline) {
          await new Promise(r => setTimeout(r, 50));
        }
        assert.ok(existsSync(readyFile), `${sigName} 用例探针未在超时前进入窗口（exited=${JSON.stringify(exited)}，stderr=${stderr}）`);

        const { pid: probePid, grandchildPid, probeDir } = JSON.parse(readFileSync(readyFile, 'utf8'));
        livePids.add(probePid);
        livePids.add(grandchildPid);
        createdProbeDirs.add(probeDir);

        assert.ok(existsSync(probeDir) && probeDir.includes('beiming-r3d-probe-'), `探针临时目录应已创建：${probeDir}`);
        assert.equal(isPidAlive(probePid), true, `${sigName} 发送前探针进程应存活`);
        assert.equal(isPidAlive(grandchildPid), true, `${sigName} 发送前探针孙子进程应存活`);
        assert.notEqual(readFileSync(manifestFile, 'utf8'), oldManifest, '发信号前目标目录应处于未校验新构建状态');
        assert.equal(readdirSync(caseDir).some(n => n.includes('.old-')), true, '发信号前应存在 .old-* 旧安装备份');

        // 发送真实 SIGTERM / SIGINT，并用有界超时防阻塞挂死
        child.kill(sigName);
        const result = await Promise.race([
          exitPromise,
          new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), 15_000)),
        ]);
        if (result.timedOut) {
          try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
          assert.fail(`发送 ${sigName} 后目标进程在 15s 内未响应退出（事件循环可能被同步阻塞）；stderr=${stderr}`);
        }

        assert.equal(result.code, expectedExit, `${sigName} 应以 ${expectedExit} 退出，实际 ${JSON.stringify(result)}；stderr=${stderr}`);
        assert.equal(result.signal, null, `${sigName} 应由信号处理器清理后正常退出`);
        const envObj = JSON.parse(stdout);
        assert.equal(envObj.exitCode, expectedExit);
        assert.equal(envObj.error.code, expectedCode);

        // cleanupAll 必须在整个进程组无任何活进程（ESRCH 或无 reaper 环境确证为 Z/X 僵尸态）后才运行 onCleanup 回调并返回
        assert.ok(existsSync(cleanupSnapFile), `${sigName} cleanupAll 必须执行登记的清理回调`);
        const snap = JSON.parse(readFileSync(cleanupSnapFile, 'utf8'));
        assert.equal(snap.allExited, true, `${sigName} cleanupAll 回报 allExited 必须为 true：${JSON.stringify(snap)}`);
        assert.equal(snap.probeErr, 'ESRCH', `${sigName} 执行清理回调时探针进程必须已回收（ESRCH）：${JSON.stringify(snap)}`);
        assert.ok(
          snap.grandchildErr === 'ESRCH' || ['Z', 'X', 'x'].includes(snap.grandchildState),
          `${sigName} 执行清理回调时孙进程必须已彻底终止（ESRCH 或确证 Z/X 僵尸态）：${JSON.stringify(snap)}`,
        );
        assert.ok(
          snap.pgidErr === 'ESRCH' || snap.pgidHasLive === false,
          `${sigName} 执行清理回调时整个进程组不得残留任何活进程：${JSON.stringify(snap)}`,
        );

        assertPidTerminated(probePid, `${sigName} 退出后探针子进程（pid=${probePid}）必须已终止`);
        assertPidTerminated(grandchildPid, `${sigName} 退出后孙进程（pid=${grandchildPid}）必须已终止，不得成孤儿`);
        assertGroupTerminated(probePid, `${sigName} 退出后探针进程组（pgid=${probePid}）不得残留活进程`);
        assert.equal(readFileSync(manifestFile, 'utf8'), oldManifest, `${sigName} 后未校验构建必须原子回滚、旧安装清单完好恢复`);
        assert.equal(existsSync(probeDir), false, `${sigName} 后 beiming-r3d-probe-* 临时目录必须被彻底清理`);
        assert.equal(
          readdirSync(caseDir).some(n => n.includes('.old-') || n.includes('.part-') || n.includes('.failed-')),
          false,
          `${sigName} 后不得残留 .old-* / .part-* / .failed-* 目录`,
        );
      }
    }
  } finally {
    for (const pid of livePids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
    }
    for (const dir of createdProbeDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    rmSync(work, { recursive: true, force: true });
  }
});

test('C4 P1 Linux 无 --init 容器（PR_SET_CHILD_SUBREAPER）僵尸态 Z 进程组检测：allExited 仍为 true 且旧安装原子恢复', { timeout: 60_000 }, async () => {
  if (process.platform !== 'linux') return;
  const work = mkdtempSync(join(tmpdir(), 'bne-subreaper-z-'));
  const createdProbeDirs = new Set();
  try {
    const f = createBuildFixture(work);
    const manifestFile = join(f.destDir, INSTALL_MARK);
    await buildRuntime({ root: f.repo, dest: f.destDir, targetDir: f.targetDir, run: f.mockRun, spawnFn: f.mockSpawn });
    const oldManifest = readFileSync(manifestFile, 'utf8');

    const fakeBin = join(work, 'fake-bin');
    mkdirSync(fakeBin, { recursive: true });
    const readyFile = join(work, 'probe-ready.json');
    const gcReadyFile = join(work, 'grandchild-ready.pid');
    const cleanupSnapFile = join(work, 'cleanup-snap.json');
    const cliUrl = new URL('../../engine/native/cli.mjs', import.meta.url).href;
    const runtimeUrl = new URL('../../engine/native/runtime.mjs', import.meta.url).href;
    const foundationCliUrl = new URL('../../core/foundation/cli.mjs', import.meta.url).href;

    // 孙进程显式忽略 SIGTERM，probe leader 正常响应 SIGTERM 先退出并托孤给外层 subreaper；
    // subreaper 故意不先 waitpid 托孤孙进程，使被 SIGKILL 杀死的孙进程以僵尸 Z 态滞留在原 pgid。
    const gcScript = [
      "process.on('SIGTERM', () => {});",
      "const fs = require('node:fs');",
      'const out = process.env.BEIMING_TEST_GC_READY_FILE;',
      "fs.writeFileSync(out + '.tmp', String(process.pid));",
      "fs.renameSync(out + '.tmp', out);",
      'setInterval(() => {}, 60000);',
    ].join(' ');
    const probeJs = `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const { existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
if (process.argv[2] === '--version') {
  console.log('0.1.0-subreaper-unverified');
  process.exit(0);
}
if (process.argv[2] === 'bundle') {
  const gcReady = process.env.BEIMING_TEST_GC_READY_FILE;
  const gc = spawn(process.execPath, ['-e', ${JSON.stringify(gcScript)}], {
    stdio: 'ignore',
    env: { ...process.env, BEIMING_TEST_GC_READY_FILE: gcReady },
  });
  const timer = setInterval(() => {
    if (!existsSync(gcReady)) return;
    clearInterval(timer);
    const ready = process.env.BEIMING_TEST_READY_FILE;
    const tmp = ready + '.tmp';
    writeFileSync(tmp, JSON.stringify({
      pid: process.pid,
      grandchildPid: Number(readFileSync(gcReady, 'utf8').trim()) || gc.pid,
      probeDir: process.cwd(),
    }));
    renameSync(tmp, ready);
  }, 20);
  setInterval(() => {}, 60000);
}
`;
    const cargoShim = join(fakeBin, 'cargo');
    writeFileSync(cargoShim, `#!/usr/bin/env node
const { chmodSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
if (process.argv[2] === '--version') { console.log('cargo 1.0.0'); process.exit(0); }
const tdIdx = process.argv.indexOf('--target-dir');
const td = tdIdx >= 0 ? process.argv[tdIdx + 1] : '';
const out = join(td, 'release');
mkdirSync(out, { recursive: true });
const bin = join(out, ${JSON.stringify(binaryFileName())});
writeFileSync(bin, ${JSON.stringify(probeJs)});
chmodSync(bin, 0o755);
writeFileSync(join(out, ${JSON.stringify(bundleLibName())}), 'subreaper-bundle-lib');
process.exit(0);
`);
    const bunShim = join(fakeBin, 'bun');
    writeFileSync(bunShim, `#!/usr/bin/env node
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
if (process.argv[2] === '--version') { console.log('1.4.5'); process.exit(0); }
mkdirSync(join(process.cwd(), 'node_modules'), { recursive: true });
process.exit(0);
`);
    chmodSync(cargoShim, 0o755);
    chmodSync(bunShim, 0o755);

    const runner = join(work, 'runner.mjs');
    writeFileSync(runner, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { bind, exitWith, onCleanup } from ${JSON.stringify(cliUrl)};
import { buildRuntime } from ${JSON.stringify(runtimeUrl)};
import { defineCommand, runCli } from ${JSON.stringify(foundationCliUrl)};
const probeErrCode = pid => {
  try { process.kill(pid, 0); return null; } catch (e) { return e?.code || 'ERR'; }
};
const readStat = pid => {
  try {
    const s = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const i = s.lastIndexOf(')');
    if (i < 0) return null;
    const f = s.slice(i + 1).trim().split(/\\s+/);
    return { state: f[0] || null, pgrp: Number(f[2]) };
  } catch { return null; }
};
const command = defineCommand({
  name: 'test:runtime-build-subreaper',
  summary: 'subreaper zombie group e2e',
  async run(ctx) {
    bind(ctx);
    onCleanup(({ allExited }) => {
      const ready = ${JSON.stringify(readyFile)};
      if (!existsSync(ready)) return;
      const { pid, grandchildPid } = JSON.parse(readFileSync(ready, 'utf8'));
      const gcStat = readStat(grandchildPid);
      writeFileSync(${JSON.stringify(cleanupSnapFile)}, JSON.stringify({
        allExited,
        probeErr: probeErrCode(pid),
        grandchildErr: probeErrCode(grandchildPid),
        grandchildState: gcStat?.state ?? null,
        grandchildPgrp: gcStat?.pgrp ?? null,
        pgidErr: probeErrCode(-pid),
      }));
    });
    const data = await buildRuntime({
      root: ${JSON.stringify(f.repo)},
      dest: ${JSON.stringify(f.destDir)},
      targetDir: ${JSON.stringify(f.targetDir)},
    });
    return { data };
  },
});
await exitWith(runCli(command));
`);

    const pySubreaper = join(work, 'subreaper.py');
    writeFileSync(pySubreaper, `
import ctypes, json, os, signal, subprocess, sys, time

PR_SET_CHILD_SUBREAPER = 36
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
    raise OSError(ctypes.get_errno(), 'prctl(PR_SET_CHILD_SUBREAPER) failed')

ready_file = sys.argv[1]
runner_js = sys.argv[2]
node_bin = sys.argv[3]

def read_proc_stat(pid):
    try:
        with open(f'/proc/{pid}/stat', 'r', encoding='utf-8') as fp:
            s = fp.read()
        i = s.rfind(')')
        if i < 0:
            return None
        fields = s[i + 1:].strip().split()
        return {'state': fields[0], 'pgrp': int(fields[2])} if len(fields) >= 3 else None
    except OSError:
        return None

proc = subprocess.Popen([node_bin, runner_js, '--json'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
probe_pid = None
gc_pid = None
probe_dir = None
try:
    deadline = time.monotonic() + 20.0
    while not os.path.exists(ready_file) and proc.poll() is None and time.monotonic() < deadline:
        time.sleep(0.05)
    if not os.path.exists(ready_file):
        out, err = proc.communicate(timeout=5)
        print(json.dumps({'error': 'probe_not_ready', 'rc': proc.returncode, 'stdout': out, 'stderr': err}))
        sys.exit(0)
    with open(ready_file, 'r', encoding='utf-8') as fp:
        info = json.load(fp)
    probe_pid = info['pid']
    gc_pid = info['grandchildPid']
    probe_dir = info['probeDir']

    os.kill(proc.pid, signal.SIGTERM)
    # 仅等待 runner 自身（communicate 调 waitpid(proc.pid)），故意暂不 waitpid 托孤孙进程以复现无 --init 容器僵尸态
    out, err = proc.communicate(timeout=15)
    gc_stat_before_reap = read_proc_stat(gc_pid)
    print(json.dumps({
        'rc': proc.returncode,
        'stdout': out,
        'stderr': err,
        'probePid': probe_pid,
        'grandchildPid': gc_pid,
        'probeDir': probe_dir,
        'gcStatBeforeReap': gc_stat_before_reap,
    }))
finally:
    if proc.poll() is None:
        try:
            proc.kill()
            proc.wait(timeout=5)
        except Exception:
            pass
    for pid in (gc_pid, probe_pid):
        if pid:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
    # 回收全部托孤孙进程，绝不泄漏僵尸
    while True:
        try:
            reaped, _ = os.waitpid(-1, os.WNOHANG)
            if reaped == 0:
                break
        except ChildProcessError:
            break
`);

    const pyRes = spawnSync('python3', [pySubreaper, readyFile, runner, process.execPath], {
      encoding: 'utf8',
      timeout: 45_000,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH || ''}`,
        BEIMING_TEST_READY_FILE: readyFile,
        BEIMING_TEST_GC_READY_FILE: gcReadyFile,
      },
    });
    assert.equal(pyRes.status, 0, `subreaper 包装器异常退出：status=${pyRes.status} stderr=${pyRes.stderr}`);
    const payload = JSON.parse(pyRes.stdout);
    assert.equal(payload.error, undefined, `探针未就绪：${JSON.stringify(payload)}`);
    if (payload.probeDir) createdProbeDirs.add(payload.probeDir);

    assert.equal(payload.rc, EXIT.SIGTERM, `SIGTERM 应以 ${EXIT.SIGTERM} 退出：${JSON.stringify(payload)}`);
    const envObj = JSON.parse(payload.stdout);
    assert.equal(envObj.exitCode, EXIT.SIGTERM);
    assert.equal(envObj.error.code, 'signal.sigterm');

    // 验证确已复现无 --init 容器下的托孤僵尸态 Z 且仍属于原 probe pgid
    assert.ok(
      payload.gcStatBeforeReap === null || (payload.gcStatBeforeReap.state === 'Z' && payload.gcStatBeforeReap.pgrp === payload.probePid),
      `托孤孙进程在 subreaper 回收前应为原 pgid(${payload.probePid}) 下的僵尸 Z 态（或已回收）：${JSON.stringify(payload.gcStatBeforeReap)}`,
    );

    assert.ok(existsSync(cleanupSnapFile), 'cleanupAll 必须执行登记的清理回调');
    const snap = JSON.parse(readFileSync(cleanupSnapFile, 'utf8'));
    assert.equal(snap.allExited, true, `无 --init 僵尸进程组场景下 cleanupAll.allExited 必须为 true：${JSON.stringify(snap)}`);
    assert.equal(snap.probeErr, 'ESRCH', `探针 leader 必须已退出回收：${JSON.stringify(snap)}`);
    assert.ok(
      snap.grandchildErr === 'ESRCH' || snap.grandchildState === 'Z',
      `孙进程在 cleanup 回调时必须为僵尸 Z 态或已回收（ESRCH），不得存活：${JSON.stringify(snap)}`,
    );
    if (snap.grandchildState === 'Z') {
      assert.equal(snap.grandchildPgrp, payload.probePid, `僵尸孙进程应仍属原 pgid：${JSON.stringify(snap)}`);
      assert.equal(snap.pgidErr, null, `复现前提：kill(-pgid, 0) 对僵尸进程组仍返回 0：${JSON.stringify(snap)}`);
    }

    assert.equal(readFileSync(manifestFile, 'utf8'), oldManifest, '无 --init 容器中断后旧安装必须原子恢复无损');
    assert.equal(existsSync(payload.probeDir), false, 'beiming-r3d-probe-* 临时目录必须被彻底清理');
    assert.equal(
      readdirSync(work).some(n => n.includes('.old-') || n.includes('.part-') || n.includes('.failed-')),
      false,
      '中断恢复后不得残留 .old-* / .part-* / .failed-* 目录',
    );
  } finally {
    for (const dir of createdProbeDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    rmSync(work, { recursive: true, force: true });
  }
});

test('C3 P1-2 probe 临时目录 onCleanup/offCleanup 生命周期：中断时在 finally 之前即清理，正常完成后解绑无泄漏', { timeout: 30_000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-probe-cleanup-'));
  try {
    const f = createBuildFixture(work);
    const manifestFile = join(f.destDir, INSTALL_MARK);
    const baseOpts = { root: f.repo, dest: f.destDir, targetDir: f.targetDir, spawnFn: f.mockSpawn, renameRetries: 2, renameRetryDelayMs: 0 };

    // 基线旧安装
    await buildRuntime({ ...baseOpts, run: f.mockRun });
    const oldManifest = readFileSync(manifestFile, 'utf8');

    // 1. 探针挂起期间触发 cleanupAll（模拟信号中断后 process.exit，finally 尚未运行）：probeDir 必须已被清理
    {
      let capturedProbeDir = null;
      let releaseProbe = null;
      let probeReadyResolve;
      const enteredProbe = new Promise(r => { probeReadyResolve = r; });
      const pendingProbeRun = (cmd, args, opts) => {
        if (cmd.endsWith(binaryFileName()) && args[0] === 'bundle') {
          capturedProbeDir = opts.cwd;
          probeReadyResolve();
          return new Promise(res => { releaseProbe = () => res({ status: 0, stdout: '', stderr: '' }); });
        }
        return f.mockRun(cmd, args, opts);
      };
      const buildPromise = buildRuntime({ ...baseOpts, run: pendingProbeRun });
      await enteredProbe;
      assert.ok(capturedProbeDir && capturedProbeDir.includes('beiming-r3d-probe-'), `应已创建探针目录：${capturedProbeDir}`);
      assert.equal(existsSync(capturedProbeDir), true, '探针运行期间临时目录应存在');

      // 在 probe 尚未返回（finally 未执行）时直接触发 cleanupAll
      await cleanupAll();
      assert.equal(existsSync(capturedProbeDir), false, 'cleanupAll 触发后即使 finally 未执行，beiming-r3d-probe-* 也必须立即被清理');
      assert.equal(readFileSync(manifestFile, 'utf8'), oldManifest, 'cleanupAll 触发后旧安装必须同步恢复');

      releaseProbe();
      await assert.rejects(buildPromise, e => e.exitCode === EXIT.FAIL && e.code === 'failure.runtime-interrupted');
      assert.equal(existsSync(capturedProbeDir), false);
      assert.equal(readdirSync(work).some(n => n.includes('.old-') || n.includes('.part-') || n.includes('.failed-')), false);
    }

    // 2. 正常构建完成：探针期间已登记清理回调，完成后调用 offCleanupFn 彻底解绑、不泄漏引用
    {
      const activeCallbacks = new Set();
      let peakDuringProbe = 0;
      let capturedProbeDir = null;
      const spyRun = (cmd, args, opts) => {
        if (cmd.endsWith(binaryFileName()) && args[0] === 'bundle') {
          capturedProbeDir = opts.cwd;
          peakDuringProbe = activeCallbacks.size;
          assert.equal(existsSync(capturedProbeDir), true);
          return { status: 0, stdout: '', stderr: '' };
        }
        return f.mockRun(cmd, args, opts);
      };
      await buildRuntime({
        ...baseOpts,
        run: spyRun,
        onCleanupFn: fn => { activeCallbacks.add(fn); return fn; },
        offCleanupFn: fn => { activeCallbacks.delete(fn); },
      });
      assert.equal(peakDuringProbe, 2, '探针执行期间应同时登记生命周期回调与 probeDir 清理回调');
      assert.equal(activeCallbacks.size, 0, '正常完成后必须经 offCleanupFn 解绑全部清理回调，不得泄漏引用');
      assert.equal(existsSync(capturedProbeDir), false, '正常完成后 probeDir 必须已清理');
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('C3 P1-3 换名两步纳入 runTransition 串行临界区：rename(dest→backup) 与 rename(staging→dest) 并发 cleanup 零竞态', { timeout: 30_000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-swap-race-'));
  try {
    const f = createBuildFixture(work);
    const manifestFile = join(f.destDir, INSTALL_MARK);
    const baseOpts = { root: f.repo, dest: f.destDir, targetDir: f.targetDir, spawnFn: f.mockSpawn, renameRetries: 2, renameRetryDelayMs: 0 };

    // 基线旧安装
    await buildRuntime({ ...baseOpts, run: f.mockRun });
    const oldManifest = readFileSync(manifestFile, 'utf8');

    // 1. renameFn(resolvedDest, backup) 进行中并发触发 cleanupAll：必须串行等待备份换名完成、读到 backed_up 并恢复旧安装
    {
      const events = [];
      let swapRenameCalls = 0;
      let bundleCalls = 0;
      let cleanupPromise = null;
      let cleanupSettled = false;
      let rmCallsDuringBackup = 0;
      let inBackupRename = false;
      const raceBackupRename = async (src, dst) => {
        if (src === f.destDir && dst.includes('.old-')) {
          events.push('backup-start');
          inBackupRename = true;
          cleanupPromise = cleanupAll().then(() => { cleanupSettled = true; events.push('cleanup-done'); });
          // 给事件循环一个完整 tick：若未纳入 runTransition 串行化，handleCleanup 会读到陈旧 staging 并立刻删 staging
          await new Promise(r => setImmediate(r));
          assert.equal(cleanupSettled, false, 'rename(dest→backup) 进行中 handleCleanup 必须串行等待临界区，不得提前返回');
          assert.equal(rmCallsDuringBackup, 0, 'rename(dest→backup) 进行中 handleCleanup 不得误读 staging 阶段提前删除暂存目录');
          await rename(src, dst);
          inBackupRename = false;
          events.push('backup-end');
          return;
        }
        if (src.includes('.part-') && dst === f.destDir) swapRenameCalls++;
        if (src.includes('.old-') && dst === f.destDir) events.push('restore-backup');
        return rename(src, dst);
      };
      const spyRm = async (target, opts) => {
        if (inBackupRename) rmCallsDuringBackup++;
        return rm(target, opts);
      };
      const spyRun = (cmd, args, opts) => {
        if (cmd.endsWith(binaryFileName()) && args[0] === 'bundle') bundleCalls++;
        return f.mockRun(cmd, args, opts);
      };
      await assert.rejects(
        buildRuntime({ ...baseOpts, run: spyRun, renameFn: raceBackupRename, rmFn: spyRm }),
        e => e.exitCode === EXIT.FAIL && e.code === 'failure.runtime-interrupted',
      );
      assert.ok(cleanupPromise);
      await cleanupPromise;
      assert.equal(swapRenameCalls, 0, '备份换名期间已收到中断信号，不得继续执行第二步 staging→dest 换名');
      assert.equal(bundleCalls, 0, '中断后不得继续启动探针');
      assert.ok(events.indexOf('backup-end') < events.indexOf('restore-backup'), `恢复备份必须在备份换名结束之后：${events.join(' -> ')}`);
      assert.equal(readFileSync(manifestFile, 'utf8'), oldManifest, '并发中断后旧安装必须完整恢复');
      assert.equal(readdirSync(work).some(n => n.includes('.old-') || n.includes('.part-') || n.includes('.failed-')), false);
    }

    // 2. renameFn(staging, resolvedDest) 进行中并发触发 cleanupAll：必须串行等待换名完成、读到 swapped 并原子移走新构建恢复旧安装
    {
      const events = [];
      let bundleCalls = 0;
      let cleanupPromise = null;
      let cleanupSettled = false;
      let restoreDuringSwap = 0;
      let inSwapRename = false;
      const raceSwapRename = async (src, dst) => {
        if (src.includes('.part-') && dst === f.destDir) {
          events.push('swap-start');
          inSwapRename = true;
          cleanupPromise = cleanupAll().then(() => { cleanupSettled = true; events.push('cleanup-done'); });
          // 给事件循环一个完整 tick：若未纳入 runTransition 串行化，handleCleanup 会读到陈旧 backed_up 并并发 rename(backup→dest)
          await new Promise(r => setImmediate(r));
          assert.equal(cleanupSettled, false, 'rename(staging→dest) 进行中 handleCleanup 必须串行等待临界区，不得提前返回');
          assert.equal(restoreDuringSwap, 0, 'rename(staging→dest) 进行中 handleCleanup 不得误读 backed_up 并发发起恢复 rename');
          await rename(src, dst);
          inSwapRename = false;
          events.push('swap-end');
          return;
        }
        if (src === f.destDir && dst.includes('.failed-')) events.push('move-failed');
        if (src.includes('.old-') && dst === f.destDir) {
          if (inSwapRename) restoreDuringSwap++;
          events.push('restore-backup');
        }
        return rename(src, dst);
      };
      const spyRun = (cmd, args, opts) => {
        if (cmd.endsWith(binaryFileName()) && args[0] === 'bundle') bundleCalls++;
        return f.mockRun(cmd, args, opts);
      };
      await assert.rejects(
        buildRuntime({ ...baseOpts, run: spyRun, renameFn: raceSwapRename }),
        e => e.exitCode === EXIT.FAIL && e.code === 'failure.runtime-interrupted',
      );
      assert.ok(cleanupPromise);
      await cleanupPromise;
      assert.equal(bundleCalls, 0, '换名期间已中断，不得再启动探针');
      const idxSwapEnd = events.indexOf('swap-end');
      const idxMoveFailed = events.indexOf('move-failed');
      const idxRestore = events.indexOf('restore-backup');
      assert.ok(idxSwapEnd >= 0 && idxMoveFailed > idxSwapEnd && idxRestore > idxMoveFailed, `必须串行等待换名结束再按 swapped 原子回滚：${events.join(' -> ')}`);
      assert.equal(readFileSync(manifestFile, 'utf8'), oldManifest, '未校验构建必须被移走且旧安装完整恢复');
      assert.equal(readdirSync(work).some(n => n.includes('.old-') || n.includes('.part-') || n.includes('.failed-')), false);
    }

    // 3. 首次安装（无旧目录）renameFn(staging, freshDest) 进行中并发触发 cleanupAll：不得残留未校验新安装
    {
      const freshDest = join(work, 'fresh-race-rt');
      let cleanupPromise = null;
      let cleanupSettled = false;
      const raceFreshSwap = async (src, dst) => {
        if (src.includes('.part-') && dst === freshDest) {
          cleanupPromise = cleanupAll().then(() => { cleanupSettled = true; });
          await new Promise(r => setImmediate(r));
          assert.equal(cleanupSettled, false, '首次安装换名进行中 handleCleanup 必须串行等待临界区');
          return rename(src, dst);
        }
        return rename(src, dst);
      };
      await assert.rejects(
        buildRuntime({ ...baseOpts, dest: freshDest, run: f.mockRun, renameFn: raceFreshSwap }),
        e => e.exitCode === EXIT.FAIL && e.code === 'failure.runtime-interrupted',
      );
      assert.ok(cleanupPromise);
      await cleanupPromise;
      assert.equal(existsSync(freshDest), false, '首次安装换名期间中断不得残留未校验目录');
      assert.equal(readdirSync(work).some(n => n.includes('.old-') || n.includes('.part-') || n.includes('.failed-')), false);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// 构造直接子进程 + 忽略 SIGTERM 孙进程夹具（POSIX 进程组超时与清理并发回归用）
function writeGrandchildFixture(dir) {
  const readyFile = join(dir, 'child-ready.json');
  const gcReadyFile = join(dir, 'gc-ready.pid');
  const gcScript = [
    "process.on('SIGTERM', () => {});",
    "const fs = require('node:fs');",
    'const out = process.env.BEIMING_TEST_GC_READY_FILE;',
    "fs.writeFileSync(out + '.tmp', String(process.pid));",
    "fs.renameSync(out + '.tmp', out);",
    'setInterval(() => {}, 60000);',
  ].join(' ');
  const childScript = join(dir, 'parent-child.cjs');
  writeFileSync(childScript, `
const { spawn } = require('node:child_process');
const { existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const gcReady = process.env.BEIMING_TEST_GC_READY_FILE;
const gc = spawn(process.execPath, ['-e', ${JSON.stringify(gcScript)}], {
  stdio: 'ignore',
  env: { ...process.env, BEIMING_TEST_GC_READY_FILE: gcReady },
});
const timer = setInterval(() => {
  if (!existsSync(gcReady)) return;
  clearInterval(timer);
  const ready = process.env.BEIMING_TEST_READY_FILE;
  writeFileSync(ready + '.tmp', JSON.stringify({
    pid: process.pid,
    grandchildPid: Number(readFileSync(gcReady, 'utf8').trim()) || gc.pid,
  }));
  renameSync(ready + '.tmp', ready);
}, 20);
setInterval(() => {}, 60000);
`);
  return { childScript, readyFile, gcReadyFile };
}

function probeProcErrCode(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'ESRCH';
  try { process.kill(pid, 0); return null; } catch (e) { return e?.code || 'ERR'; }
}

function readLinuxState(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const i = s.lastIndexOf(')');
    return i >= 0 ? (s.slice(i + 1).trim().split(/\s+/)[0] || null) : null;
  } catch { return null; }
}

function isPidLive(pid) {
  if (probeProcErrCode(pid) !== null) return false;
  const st = readLinuxState(pid);
  return st === null || !['Z', 'X', 'x'].includes(st);
}

function isGroupLive(pgid) {
  if (probeProcErrCode(-pgid) !== null) return false;
  if (process.platform !== 'linux') return true;
  try {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      let s;
      try { s = readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }
      const i = s.lastIndexOf(')');
      if (i < 0) continue;
      const fields = s.slice(i + 1).trim().split(/\s+/);
      if (fields.length >= 3 && Number(fields[2]) === pgid && !['Z', 'X', 'x'].includes(fields[0])) return true;
    }
    return false;
  } catch { return true; }
}

test('C5 P1-1 spawnStream 超时 + 忽略 SIGTERM 孙进程生产 CLI 端到端：保活定时器不提前排空，exit 124 + 合法 JSON 超时信封 + 0 孤儿', { timeout: 30_000 }, async () => {
  if (process.platform === 'win32') return;
  const work = mkdtempSync(join(tmpdir(), 'bne-c5-timeout-e2e-'));
  const livePids = new Set();
  try {
    const { childScript, readyFile, gcReadyFile } = writeGrandchildFixture(work);
    const cliUrl = new URL('../../engine/native/cli.mjs', import.meta.url).href;
    const foundationCliUrl = new URL('../../core/foundation/cli.mjs', import.meta.url).href;
    const runner = join(work, 'runner.mjs');
    writeFileSync(runner, `
import { bind, exitWith, spawnStream } from ${JSON.stringify(cliUrl)};
import { defineCommand, runCli } from ${JSON.stringify(foundationCliUrl)};
const command = defineCommand({
  name: 'test:timeout-grandchild',
  summary: 'spawnStream timeout with SIGTERM-ignoring grandchild',
  async run(ctx) {
    bind(ctx);
    await spawnStream(process.execPath, [${JSON.stringify(childScript)}], {
      timeoutMs: 1000,
      quiet: true,
      label: '超时探针',
    });
    return { data: { ok: true } };
  },
});
await exitWith(runCli(command));
`);

    const cliProc = spawn(process.execPath, [runner, '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        BEIMING_TEST_READY_FILE: readyFile,
        BEIMING_TEST_GC_READY_FILE: gcReadyFile,
      },
    });
    if (cliProc.pid) livePids.add(cliProc.pid);
    let stdout = '';
    let stderr = '';
    cliProc.stdout.on('data', d => { stdout += d; });
    cliProc.stderr.on('data', d => { stderr += d; });
    const exitPromise = new Promise(resolve => {
      cliProc.once('close', (code, signal) => resolve({ code, signal }));
    });

    let guardTimer;
    const result = await Promise.race([
      exitPromise,
      new Promise(resolve => { guardTimer = setTimeout(() => resolve({ timedOut: true }), 15_000); }),
    ]);
    clearTimeout(guardTimer);
    if (result.timedOut) {
      try { cliProc.kill('SIGKILL'); } catch { /* 忽略 */ }
      assert.fail(`超时 CLI 进程在 15s 内未结束；stderr=${stderr}`);
    }

    assert.ok(existsSync(readyFile), `直接子进程与孙进程应在 timeoutMs(1000ms) 前就绪并写 readyFile；stderr=${stderr}`);
    const { pid: probePid, grandchildPid } = JSON.parse(readFileSync(readyFile, 'utf8'));
    livePids.add(probePid);
    livePids.add(grandchildPid);

    // 核心断言：绝不能因 unref() 提前排空事件循环导致 exit 13 / exit 0 或无信封输出
    assert.equal(result.code, EXIT.TIMEOUT, `生产 CLI 入口超时必须退出 124，实际 ${JSON.stringify(result)}；stdout=${stdout}；stderr=${stderr}`);
    assert.equal(result.signal, null);
    let envObj;
    try {
      envObj = JSON.parse(stdout);
    } catch (e) {
      assert.fail(`stdout 必须为合法 JSON 超时信封（解析失败：${e.message}）；stdout=${stdout}；stderr=${stderr}`);
    }
    assert.equal(envObj.ok, false);
    assert.equal(envObj.exitCode, EXIT.TIMEOUT);
    assert.equal(envObj.error.code, 'timeout.process');
    assert.equal(isPidLive(probePid), false, `超时退出后直接子进程（pid=${probePid}）必须已终止`);
    assert.equal(isPidLive(grandchildPid), false, `超时退出后忽略 SIGTERM 的孙进程（pid=${grandchildPid}）必须已被 SIGKILL 终止，0 孤儿`);
    assert.equal(isGroupLive(probePid), false, `超时退出后进程组（pgid=${probePid}）不得残留活进程`);
  } finally {
    for (const pid of livePids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
      try { process.kill(-pid, 'SIGKILL'); } catch { /* 已退出 */ }
    }
    rmSync(work, { recursive: true, force: true });
  }
});

test('C5 P1-2 cleanupAll single-flight 并发重入 + activeGroups 覆盖 children.delete 窗口竞态', { timeout: 30_000 }, async () => {
  if (process.platform === 'win32') return;
  const work = mkdtempSync(join(tmpdir(), 'bne-c5-cleanup-race-'));
  const livePids = new Set();
  try {
    // 1. 并发重入：c1 = cleanupAll() 进行中，200ms 后发起 c2 = cleanupAll()；
    //    c2 不得覆写 killingChildrenPromise、不得抢先执行 onCleanup、不得在孙进程仍存活时提前返回
    {
      const subDir = join(work, 'reentry');
      mkdirSync(subDir, { recursive: true });
      const { childScript, readyFile, gcReadyFile } = writeGrandchildFixture(subDir);
      const spawnPromise = spawnStream(process.execPath, [childScript], {
        quiet: true,
        label: 'c5-reentry',
        env: {
          ...process.env,
          BEIMING_TEST_READY_FILE: readyFile,
          BEIMING_TEST_GC_READY_FILE: gcReadyFile,
        },
      });
      spawnPromise.catch(() => { /* 防断言提前抛错时产生未捕获拒绝 */ });
      const readyDeadline = Date.now() + 10_000;
      while (!existsSync(readyFile) && Date.now() < readyDeadline) {
        await new Promise(r => setTimeout(r, 25));
      }
      assert.ok(existsSync(readyFile), '并发重入用例：子进程与孙进程必须就绪');
      const { pid: probePid, grandchildPid } = JSON.parse(readFileSync(readyFile, 'utf8'));
      livePids.add(probePid);
      livePids.add(grandchildPid);
      assert.equal(isPidLive(probePid), true);
      assert.equal(isPidLive(grandchildPid), true);

      const snapshots = [];
      const cb = onCleanup(({ allExited }) => {
        snapshots.push({
          allExited,
          probeLive: isPidLive(probePid),
          gcLive: isPidLive(grandchildPid),
          groupLive: isGroupLive(probePid),
        });
      });
      try {
        let c1Settled = false;
        let c2Settled = false;
        const c1 = cleanupAll();
        c1.then(() => { c1Settled = true; });

        await new Promise(r => setTimeout(r, 200));
        assert.equal(isPidLive(grandchildPid), true, 't=200ms 宽限期内忽略 SIGTERM 的孙进程应仍存活');
        assert.equal(c1Settled, false, 't=200ms c1 不得在孙进程存活时提前结算');
        assert.equal(snapshots.length, 0, 't=200ms 孙进程仍存活，onCleanup 不得触发');

        const c2 = cleanupAll();
        c2.then(() => { c2Settled = true; });
        await new Promise(r => setTimeout(r, 150));
        assert.equal(isPidLive(grandchildPid), true, 't=350ms 宽限期内孙进程仍存活');
        assert.equal(c2Settled, false, '并发重入的 c2 严禁在孙进程被 SIGKILL 清空前抢跑返回');
        assert.equal(snapshots.length, 0, '并发重入的 c2 严禁抢先执行 cleanups.splice(0)');

        const [r1, r2] = await Promise.all([c1, c2]);
        await spawnPromise.catch(() => {});
        assert.deepEqual(r1, { allExited: true });
        assert.deepEqual(r2, { allExited: true });
        assert.equal(snapshots.length, 1, '并发重入下 onCleanup 只应执行一次');
        assert.deepEqual(snapshots[0], { allExited: true, probeLive: false, gcLive: false, groupLive: false });
        assert.equal(isPidLive(probePid), false);
        assert.equal(isPidLive(grandchildPid), false);
        assert.equal(isGroupLive(probePid), false);
      } finally {
        offCleanup(cb);
      }

      // single-flight 门控必须在 finally 复位，后续顺序调用可正常执行
      let ranAfter = false;
      const cbAfter = onCleanup(() => { ranAfter = true; });
      try {
        const r3 = await cleanupAll();
        assert.deepEqual(r3, { allExited: true });
        assert.equal(ranAfter, true, 'cleanupAll 完成后门控必须复位，支持后续顺序清理');
      } finally {
        offCleanup(cbAfter);
      }
    }

    // 2. children.delete 窗口竞态：spawnStream(timeoutMs>0) 超时后直接子进程刚 close（children 已删），
    //    而忽略 SIGTERM 的孙进程仍在 -pgid 内存活；此时触发 cleanupAll() 必须依赖 activeGroups 等到 SIGKILL 清空
    {
      const subDir = join(work, 'window-race');
      mkdirSync(subDir, { recursive: true });
      const { childScript, readyFile, gcReadyFile } = writeGrandchildFixture(subDir);
      const spawnPromise = spawnStream(process.execPath, [childScript], {
        timeoutMs: 1000,
        quiet: true,
        label: 'c5-window-race',
        env: {
          ...process.env,
          BEIMING_TEST_READY_FILE: readyFile,
          BEIMING_TEST_GC_READY_FILE: gcReadyFile,
        },
      });
      spawnPromise.catch(() => { /* 防断言提前抛错时产生未捕获拒绝 */ });
      const readyDeadline = Date.now() + 10_000;
      while (!existsSync(readyFile) && Date.now() < readyDeadline) {
        await new Promise(r => setTimeout(r, 25));
      }
      assert.ok(existsSync(readyFile), '窗口竞态用例：子进程与孙进程应在 timeoutMs 前就绪');
      const { pid: probePid, grandchildPid } = JSON.parse(readFileSync(readyFile, 'utf8'));
      livePids.add(probePid);
      livePids.add(grandchildPid);

      // 等到 timeoutMs 触发 SIGTERM 且直接子进程刚退出（进入 children.delete 后的窗口），同时孙进程仍存活
      const closeDeadline = Date.now() + 5_000;
      while (isPidLive(probePid) && Date.now() < closeDeadline) {
        await new Promise(r => setTimeout(r, 20));
      }
      assert.equal(isPidLive(probePid), false, 'timeoutMs 后直接子进程应已响应 SIGTERM 退出');
      // 留出 50ms 确保 child.on('close') 与 children.delete(child) 已执行完毕
      await new Promise(r => setTimeout(r, 50));
      assert.equal(isPidLive(grandchildPid), true, '进入 children.delete 窗口时孙进程应仍忽略 SIGTERM 存活');

      const snapshots = [];
      const cb = onCleanup(({ allExited }) => {
        snapshots.push({
          allExited,
          probeLive: isPidLive(probePid),
          gcLive: isPidLive(grandchildPid),
          groupLive: isGroupLive(probePid),
        });
      });
      try {
        let settled = false;
        const c = cleanupAll();
        c.then(() => { settled = true; });
        await new Promise(r => setTimeout(r, 150));
        assert.equal(isPidLive(grandchildPid), true, '窗口内孙进程尚未到 SIGKILL 宽限期，应仍存活');
        assert.equal(settled, false, 'children 为空但 activeGroups 仍有存活孙进程时，cleanupAll 严禁抢先返回');
        assert.equal(snapshots.length, 0, '孙进程存活期间严禁提前执行 onCleanup');

        const res = await c;
        await assert.rejects(spawnPromise, e => e.exitCode === EXIT.TIMEOUT && e.code === 'timeout.process');
        assert.deepEqual(res, { allExited: true });
        assert.equal(snapshots.length, 1);
        assert.deepEqual(snapshots[0], { allExited: true, probeLive: false, gcLive: false, groupLive: false });
        assert.equal(isPidLive(probePid), false);
        assert.equal(isPidLive(grandchildPid), false);
        assert.equal(isGroupLive(probePid), false);
      } finally {
        offCleanup(cb);
      }
    }
  } finally {
    for (const pid of livePids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
      try { process.kill(-pid, 'SIGKILL'); } catch { /* 已退出 */ }
    }
    rmSync(work, { recursive: true, force: true });
  }
});
