// B 路线构建安装目录端到端测试，cargo 与 bun 使用本地替身。
// 主题样式表 engine/cli/template/theme.css：源码里缺失时在 cargo build 之前拒绝；暂存后的 sha256 写进构建清单 themeSha256，
// 装好之后缺文件 / 被篡改 / 清单缺字段都过不了 resolveRuntime。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { INSTALL_MARK, assertReplaceable, binaryFileName, buildRuntime, bundleLibName, resolveRuntime } from '../../engine/native/runtime.mjs';
import { EXIT } from '../../engine/native/cli.mjs';

test('assertReplaceable 与 buildRuntime：非空非标记目录拒绝覆盖（exit 2）；端到端模拟构建跳过失效链接并在仓外跑 bun install', async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-build-'));
  try {
    // 构造小型临时 git 仓库，含 packages/raea/Cargo.toml、sdk/{raea,react/js,react/tw} 及一条指向不存在路径的失效符号链接
    const repo = join(work, 'repo');
    mkdirSync(join(repo, 'engine/native'), { recursive: true });
    mkdirSync(join(repo, 'packages/raea/sdk/raea/bench/bevy/passes'), { recursive: true });
    mkdirSync(join(repo, 'packages/raea/sdk/react/js'), { recursive: true });
    mkdirSync(join(repo, 'packages/raea/sdk/react/tw'), { recursive: true });
    writeFileSync(join(repo, 'packages/raea/Cargo.toml'), '[workspace]\n');
    writeFileSync(join(repo, 'packages/raea/sdk/tsconfig.base.json'), '{"compilerOptions":{}}\n');
    writeFileSync(join(repo, 'packages/raea/sdk/raea/package.json'), '{"name":"beiming-raea"}\n');
    writeFileSync(join(repo, 'packages/raea/sdk/react/js/package.json'), '{"name":"react-js"}\n');
    writeFileSync(join(repo, 'packages/raea/sdk/react/tw/package.json'), '{"name":"react-tw"}\n');
    if (process.platform !== 'win32') {
      symlinkSync('../../../../../no/such/media', join(repo, 'packages/raea/sdk/raea/bench/bevy/passes/media'));
    }
    mkdirSync(join(repo, 'packages/raea/engine/cli/template'), { recursive: true });
    writeFileSync(join(repo, 'packages/raea/engine/cli/template/theme.css'), ':root { --brand: red; }');
    spawnSync('git', ['init', '-q'], { cwd: repo, timeout: 30000 });
    writeFileSync(join(repo, 'engine/native/runtime.lock.json'), JSON.stringify({
      schemaVersion: 2,
      sourceDir: 'packages/raea',
      binaryName: 'beiming-raea',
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
        assert.equal(opts.cwd, join(repo, 'packages/raea'));
        assert.ok(args.includes('--no-default-features'));
        const relOut = join(targetDir, 'release');
        mkdirSync(relOut, { recursive: true });
        writeFileSync(join(relOut, binaryFileName()), '#!/bin/sh\necho 0.1.0-checkout\n');
        writeFileSync(join(relOut, bundleLibName()), 'mock-bundle-dylib');
        return { code: 0, signal: null, stdout: '', stderr: '' };
      }
      if (cmd === 'bun') {
        assert.deepEqual(args, ['install', '--frozen-lockfile'], 'bun install 要按 bun.lock 原样安装，不得改写锁');
        assert.equal(opts.cwd.startsWith(repo), false, '绝不能在仓内 packages/raea/ 运行 bun install');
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
    const srcTheme = join(repo, 'packages/raea/engine/cli/template/theme.css');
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

    const installedTheme = join(destDir, 'share/beiming_raea/engine/cli/template/theme.css');
    assert.equal(readFileSync(installedTheme, 'utf8'), ':root { --brand: red; }');
    const themeSha = createHash('sha256').update(readFileSync(installedTheme)).digest('hex');
    assert.equal(res.themeSha256, themeSha, 'build 结果要回报暂存后主题样式表的 sha256');
    const manifestFile = join(destDir, INSTALL_MARK);
    const manifestBody = readFileSync(manifestFile, 'utf8');
    assert.equal(JSON.parse(manifestBody).themeSha256, themeSha, '构建清单要记录 themeSha256');
    assert.equal(res.lockUpdated, true);
    assert.equal(res.version, '0.1.0-checkout');
    assert.equal(bunCalls.length, 3, '应在暂存目录的 raea、react/js、react/tw 各执行一次 bun install');
    assert.equal(existsSync(join(repo, 'packages/raea/sdk/raea/node_modules')), false, '仓库内 packages/raea 不得被写入 node_modules');
    assert.equal(existsSync(join(destDir, 'share/beiming_raea/sdk/raea/bench')), false, '复制 SDK 时跳过 bench/（避免失效链接）');
    assert.equal(existsSync(join(destDir, INSTALL_MARK)), true);
    assert.equal(readdirSync(work).some(f => f.includes('.part-')), false, '成功后不得残留 .part 临时目录');

    // 刷新后的锁文件与构建产物可以直接通过 resolveRuntime 校验
    const updatedLock = JSON.parse(readFileSync(join(repo, 'engine/native/runtime.lock.json'), 'utf8'));
    assert.equal(updatedLock.sourceTree, res.sourceTree);
    const verified = await resolveRuntime({ env: { RAEA_BIN: res.exe }, root: repo });
    assert.equal(verified.verified, true);
    assert.equal(verified.binarySha256, res.binarySha256);
    assert.equal(verified.bundleSha256, res.bundleSha256);
    assert.equal(verified.sdkSha256, res.sdkSha256);
    assert.equal(verified.themeSha256, themeSha);

    // 装好之后主题缺文件 / 被篡改，或清单缺 themeSha256（旧清单）→ resolveRuntime 一律拒收（exit 3，env.runtime-hash）
    const rejectsTheme = () => assert.rejects(
      resolveRuntime({ env: { RAEA_BIN: res.exe }, root: repo }),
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
    assert.equal((await resolveRuntime({ env: { RAEA_BIN: res.exe }, root: repo })).themeSha256, themeSha, '恢复后必须重新通过校验');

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
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
