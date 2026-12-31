// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { loadConfig } from '../../core/foundation/config.mjs';
import {
  DEFAULT_DATA2_CANDIDATES,
  buildR3dCargoEnv,
  canonicalPathSync,
  defaultProbeWritable,
  isPathInside,
  resolveR3dTargetDir,
} from '../../engine/native/r3d-target.mjs';
import { buildRuntime, binaryFileName, bundleLibName } from '../../engine/native/runtime.mjs';
import { EXIT } from '../../engine/native/cli.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const R3D_TEST_CLI = join(REPO_ROOT, 'tools/r3d-test.mjs');

test('resolveR3dTargetDir: 严格优先级、Linux /mnt/data2 探测与跨平台回退', () => {
  assert.deepEqual(DEFAULT_DATA2_CANDIDATES, [
    '/mnt/data2/r3d-target',
    '/mnt/data2/beiming-render/r3d-target',
  ]);
  assert.equal(DEFAULT_DATA2_CANDIDATES.some(p => p.toLowerCase().includes('showcase')), false);

  const envAll = {
    BEIMING_R3D_TARGET_DIR: '/custom/beiming-target',
    CARGO_TARGET_DIR: '/custom/cargo-target',
    XDG_CACHE_HOME: '/custom/xdg',
  };
  assert.deepEqual(
    resolveR3dTargetDir({ explicitTargetDir: '/cli/target', env: envAll, platform: 'linux', probeWritable: () => true }),
    { targetDir: '/cli/target', source: 'cli' },
  );
  assert.deepEqual(
    resolveR3dTargetDir({ env: envAll, platform: 'linux', probeWritable: () => true }),
    { targetDir: '/custom/beiming-target', source: 'env:BEIMING_R3D_TARGET_DIR' },
  );
  assert.deepEqual(
    resolveR3dTargetDir({ env: { CARGO_TARGET_DIR: '/custom/cargo-target' }, platform: 'linux', probeWritable: () => true }),
    { targetDir: '/custom/cargo-target', source: 'env:CARGO_TARGET_DIR' },
  );

  // Linux 自动探测 /mnt/data2：首选 /mnt/data2/r3d-target，不可写时次选 /mnt/data2/beiming-render/r3d-target
  assert.deepEqual(
    resolveR3dTargetDir({ env: {}, platform: 'linux', probeWritable: p => p === '/mnt/data2/r3d-target' }),
    { targetDir: '/mnt/data2/r3d-target', source: 'linux:data2' },
  );
  assert.deepEqual(
    resolveR3dTargetDir({ env: {}, platform: 'linux', probeWritable: p => p === '/mnt/data2/beiming-render/r3d-target' }),
    { targetDir: '/mnt/data2/beiming-render/r3d-target', source: 'linux:data2' },
  );
  // Linux 无可用 /mnt/data2 时优雅回退 cacheBase
  assert.deepEqual(
    resolveR3dTargetDir({ env: { XDG_CACHE_HOME: '/var/cache/u' }, platform: 'linux', probeWritable: () => false }),
    { targetDir: '/var/cache/u/beiming/r3d-target', source: 'cache-fallback' },
  );

  // macOS 与 Windows 绝不探测 Linux /mnt/data2
  let probed = 0;
  const countProbe = () => { probed++; return true; };
  const macHome = '/Users/<you>';
  const winDrive = 'Z:';
  const winAppData = [winDrive, 'AppData', 'Local'].join('\\');
  assert.deepEqual(
    resolveR3dTargetDir({ env: { HOME: macHome }, platform: 'darwin', probeWritable: countProbe }),
    { targetDir: `${macHome}/.cache/beiming/r3d-target`, source: 'cache-fallback' },
  );
  assert.deepEqual(
    resolveR3dTargetDir({ env: { LOCALAPPDATA: winAppData }, platform: 'win32', probeWritable: countProbe }),
    { targetDir: [winAppData, 'beiming', 'r3d-target'].join('\\'), source: 'cache-fallback' },
  );
  assert.equal(probed, 0, '非 Linux 平台不得探测 /mnt/data2');
});

test('isPathInside: POSIX、Windows 大小写/反斜杠、前缀碰撞与 symlink 规范化', async () => {
  assert.equal(isPathInside('/a/beiming-showcase/r3d-target', '/a/beiming-showcase', { platform: 'linux' }), true);
  assert.equal(isPathInside('/a/beiming-showcase/..cargo-cache', '/a/beiming-showcase', { platform: 'linux' }), true);
  assert.equal(isPathInside('/a/beiming-showcase', '/a/beiming-showcase', { platform: 'linux' }), true);
  assert.equal(isPathInside('/a/beiming-showcase-other/target', '/a/beiming-showcase', { platform: 'linux' }), false);

  const winRoot = ['Z:', 'Work', 'Beiming-Showcase'].join('\\');
  const winChild = [winRoot, 'R3D-Target'].join('\\');
  const winDotDotName = [winRoot, '..cargo-cache'].join('\\');
  const winSibling = ['Z:', 'Work', 'Beiming-Showcase2', 'target'].join('\\');
  assert.equal(isPathInside(winChild, ['z:', 'work', 'beiming-showcase'].join('/'), { platform: 'win32' }), true);
  assert.equal(isPathInside(winDotDotName, winRoot, { platform: 'win32' }), true);
  assert.equal(isPathInside(winSibling, winRoot, { platform: 'win32' }), false);

  const work = mkdtempSync(join(tmpdir(), 'r3d-inside-'));
  try {
    const showcase = join(work, 'beiming-showcase');
    const sub = join(showcase, 'sub');
    mkdirSync(sub, { recursive: true });
    const link = join(work, 'outside-link');
    symlinkSync(sub, link);
    assert.equal(isPathInside(join(link, 'r3d-target'), showcase, { platform: process.platform }), true);
    assert.equal(defaultProbeWritable(join(work, 'new-target-dir')), true);
    assert.equal(defaultProbeWritable(join(work, 'missing-parent', 'new-target-dir')), false);

    // 悬空符号链接：绝不回退父目录判可写，且 canonicalPathSync / isPathInside 必须穿透到真实目标
    const danglingAbs = join(work, 'dangling-abs');
    symlinkSync(join(showcase, 'nonexistent-target'), danglingAbs);
    assert.equal(defaultProbeWritable(danglingAbs), false, '可写父目录下的悬空软链不得判可写');
    assert.equal(isPathInside(danglingAbs, showcase, { platform: process.platform }), true);
    assert.equal(isPathInside(join(danglingAbs, 'sub'), showcase, { platform: process.platform }), true);

    const danglingRel = join(work, 'dangling-rel');
    symlinkSync('beiming-showcase/r3d-target', danglingRel);
    assert.equal(isPathInside(danglingRel, showcase, { platform: process.platform }), true);

    // 软链环路必须 fail-closed 抛 ELOOP
    const loopA = join(work, 'loop-a');
    const loopB = join(work, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    assert.throws(() => canonicalPathSync(loopA), err => err?.code === 'ELOOP');
  } finally {
    await fsRetryRm(work, { recursive: true, force: true });
  }
});

test('buildR3dCargoEnv: Linux 默认关闭 debuginfo 并 strip debuginfo，macOS/Windows 不触碰，可显式覆盖', () => {
  const linuxDefault = buildR3dCargoEnv(
    { PATH: '/usr/bin', BEIMING_R3D_BUNDLE_SKIP: '1', BEIMING_R3D_HOME: '/evil' },
    { platform: 'linux', targetDir: '/mnt/data2/r3d-target' },
  );
  assert.equal(linuxDefault.CARGO_TARGET_DIR, '/mnt/data2/r3d-target');
  assert.equal(linuxDefault.CARGO_PROFILE_RELEASE_DEBUG, '0');
  assert.equal(linuxDefault.CARGO_PROFILE_RELEASE_STRIP, 'debuginfo');
  assert.equal(linuxDefault.BEIMING_R3D_BUNDLE_SKIP, undefined);
  assert.equal(linuxDefault.BEIMING_R3D_HOME, undefined);

  const linuxKeepEnv = buildR3dCargoEnv(
    { BEIMING_R3D_KEEP_DEBUG: '1' },
    { platform: 'linux', targetDir: '/mnt/data2/r3d-target' },
  );
  assert.equal(linuxKeepEnv.CARGO_PROFILE_RELEASE_DEBUG, undefined);
  assert.equal(linuxKeepEnv.CARGO_PROFILE_RELEASE_STRIP, undefined);

  // 对齐 core/foundation/config.mjs 的 bool() 口径（仅 1/true 为真，yes/on 不视为真）
  assert.equal(loadConfig({ BEIMING_R3D_KEEP_DEBUG: '1' }).get('BEIMING_R3D_KEEP_DEBUG'), true);
  assert.equal(loadConfig({ BEIMING_R3D_KEEP_DEBUG: 'true' }).get('BEIMING_R3D_KEEP_DEBUG'), true);
  assert.equal(loadConfig({ BEIMING_R3D_KEEP_DEBUG: '0' }).get('BEIMING_R3D_KEEP_DEBUG'), false);
  const linuxYesNotTruthy = buildR3dCargoEnv({ BEIMING_R3D_KEEP_DEBUG: 'yes' }, { platform: 'linux' });
  assert.equal(linuxYesNotTruthy.CARGO_PROFILE_RELEASE_DEBUG, '0');
  assert.equal(linuxYesNotTruthy.CARGO_PROFILE_RELEASE_STRIP, 'debuginfo');

  const linuxKeepFlag = buildR3dCargoEnv({}, { platform: 'linux', keepDebuginfo: true });
  assert.equal(linuxKeepFlag.CARGO_PROFILE_RELEASE_DEBUG, undefined);
  assert.equal(linuxKeepFlag.CARGO_PROFILE_RELEASE_STRIP, undefined);

  const linuxExplicit = buildR3dCargoEnv(
    { CARGO_PROFILE_RELEASE_DEBUG: 'line-tables-only', CARGO_PROFILE_RELEASE_STRIP: 'none' },
    { platform: 'linux' },
  );
  assert.equal(linuxExplicit.CARGO_PROFILE_RELEASE_DEBUG, 'line-tables-only');
  assert.equal(linuxExplicit.CARGO_PROFILE_RELEASE_STRIP, 'none');

  // 显式请求非零 debuginfo 且未设 strip 时，不得默认注入 strip=debuginfo
  for (const lvl of ['2', '1', 'full', 'limited', 'line-tables-only', 'line-directives-only', 'true']) {
    const req = buildR3dCargoEnv({ CARGO_PROFILE_RELEASE_DEBUG: lvl }, { platform: 'linux' });
    assert.equal(req.CARGO_PROFILE_RELEASE_DEBUG, lvl);
    assert.equal(req.CARGO_PROFILE_RELEASE_STRIP, undefined, `显式 debug=${lvl} 时不得静默注入 strip=debuginfo`);
  }
  for (const zero of ['0', 'none', 'false']) {
    const z = buildR3dCargoEnv({ CARGO_PROFILE_RELEASE_DEBUG: zero }, { platform: 'linux' });
    assert.equal(z.CARGO_PROFILE_RELEASE_STRIP, 'debuginfo', `debug=${zero} 时仍默认 strip=debuginfo`);
  }

  for (const plat of ['darwin', 'win32']) {
    const other = buildR3dCargoEnv({}, { platform: plat, targetDir: '/tmp/r3d-target' });
    assert.equal(other.CARGO_PROFILE_RELEASE_DEBUG, undefined, `${plat} 不得覆写 release debug`);
    assert.equal(other.CARGO_PROFILE_RELEASE_STRIP, undefined, `${plat} 不得覆写 release strip（保护 macOS JIT entitlement）`);
  }
});

test('tools/r3d-test.mjs --dry-run: 解析共享 targetDir、透传参数并在违规时必红', async () => {
  const work = mkdtempSync(join(tmpdir(), 'r3d-test-cli-'));
  try {
    const showcase = join(work, 'beiming-showcase');
    const externalTarget = join(work, 'shared-r3d-target');
    mkdirSync(showcase, { recursive: true });

    const ok = spawnSync(
      process.execPath,
      [R3D_TEST_CLI, '--dry-run', '--json', '--showcase-dir', showcase, '--target-dir', externalTarget, '--release', '--jobs', '4', '-p', 'beiming-r3d-cli', '--', '--nocapture'],
      { encoding: 'utf8' },
    );
    assert.equal(ok.status, 0, ok.stderr);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.targetDir, resolve(externalTarget));
    assert.equal(parsed.targetSource, 'cli');
    assert.ok(parsed.args.includes('--release'));
    assert.ok(parsed.args.includes('--jobs'));
    assert.ok(parsed.args.includes('-p'));
    assert.ok(parsed.args.includes('--nocapture'));
    if (process.platform === 'linux') {
      assert.equal(parsed.env.CARGO_PROFILE_RELEASE_DEBUG, '0');
      assert.equal(parsed.env.CARGO_PROFILE_RELEASE_STRIP, 'debuginfo');
    }

    // 负向必红：target-dir 落在 showcase 内
    const bad = spawnSync(
      process.execPath,
      [R3D_TEST_CLI, '--dry-run', '--showcase-dir', showcase, '--target-dir', join(showcase, 'r3d-target')],
      { encoding: 'utf8' },
    );
    assert.notEqual(bad.status, 0, 'target-dir 落在 showcase 内必须报红');
    assert.match(bad.stderr, /r3d-target-guard FAIL/);

    // 负向必红（独立于 showcase）：--target-dir / 环境变量 / symlink / 悬空 symlink 指向仓内路径一律拒绝
    const repoLink = join(work, 'link-into-repo');
    symlinkSync(join(REPO_ROOT, 'packages/r3d'), repoLink);
    const repoDanglingLink = join(work, 'dangling-into-repo');
    symlinkSync(join(REPO_ROOT, 'packages/r3d/target'), repoDanglingLink);
    const inRepoCases = [
      { label: '--target-dir packages/r3d/target', args: ['--dry-run', '--target-dir', join(REPO_ROOT, 'packages/r3d/target')], env: {} },
      { label: 'CARGO_TARGET_DIR in repo', args: ['--dry-run'], env: { CARGO_TARGET_DIR: join(REPO_ROOT, 'target') } },
      { label: 'BEIMING_R3D_TARGET_DIR in repo', args: ['--dry-run'], env: { BEIMING_R3D_TARGET_DIR: join(REPO_ROOT, 'packages/r3d/target') } },
      { label: 'symlink into repo', args: ['--dry-run', '--target-dir', join(repoLink, 'target')], env: {} },
      { label: 'dangling symlink into repo', args: ['--dry-run', '--target-dir', repoDanglingLink], env: {} },
    ];
    for (const c of inRepoCases) {
      const env = { ...process.env };
      delete env.BEIMING_SHOWCASE_DIR;
      delete env.BEIMING_R3D_TARGET_DIR;
      delete env.CARGO_TARGET_DIR;
      Object.assign(env, c.env);
      const r = spawnSync(process.execPath, [R3D_TEST_CLI, ...c.args], { cwd: work, env, encoding: 'utf8' });
      assert.equal(r.status, 2, `${c.label} 必须返回 exit 2`);
      assert.match(r.stderr, /Cargo 构建目录位于仓库内/);
    }

    // 负向必红：CLI 缺值 / 空值 / 标志型值 / 非法 jobs 一律 exit 2
    const badCliArgs = [
      ['--dry-run', '--showcase-dir'],
      ['--dry-run', '--showcase-dir='],
      ['--dry-run', '--showcase-dir', '   '],
      ['--dry-run', '--target-dir'],
      ['--dry-run', '--target-dir', '--release'],
      ['--dry-run', '--jobs'],
      ['--dry-run', '--jobs', '0'],
      ['--dry-run', '-j', 'abc'],
    ];
    for (const args of badCliArgs) {
      const r = spawnSync(process.execPath, [R3D_TEST_CLI, ...args], { cwd: work, encoding: 'utf8' });
      assert.equal(r.status, 2, `非法 CLI 参数 ${JSON.stringify(args)} 必须返回 exit 2`);
    }
  } finally {
    await fsRetryRm(work, { recursive: true, force: true });
  }
});

test('buildRuntime 集成门禁：拒绝 targetDir 落入 showcase 或构建期间污染 showcase', async () => {
  const work = mkdtempSync(join(tmpdir(), 'r3d-rt-guard-'));
  try {
    const repo = join(work, 'repo');
    mkdirSync(join(repo, 'engine/native'), { recursive: true });
    mkdirSync(join(repo, 'packages/r3d/sdk/r3d/src'), { recursive: true });
    mkdirSync(join(repo, 'packages/r3d/engine/cli/template'), { recursive: true });
    writeFileSync(join(repo, 'packages/r3d/Cargo.toml'), '[workspace]\n');
    writeFileSync(join(repo, 'packages/r3d/sdk/r3d/package.json'), '{"name":"beiming-r3d"}\n');
    writeFileSync(join(repo, 'packages/r3d/sdk/r3d/src/index.ts'), 'export const v = 1;\n');
    writeFileSync(join(repo, 'packages/r3d/engine/cli/template/theme.css'), ':root{}');
    spawnSync('git', ['init', '-q'], { cwd: repo });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo });
    spawnSync('git', ['add', '--', 'packages/r3d'], { cwd: repo });
    spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    const tree = spawnSync('git', ['rev-parse', 'HEAD:packages/r3d'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(repo, 'engine/native/runtime.lock.json'), JSON.stringify({
      schemaVersion: 2, sourceDir: 'packages/r3d', binaryName: 'beiming-r3d', version: '0.1.0-checkout', sourceTree: tree,
    }));

    const showcase = join(work, 'beiming-showcase');
    mkdirSync(showcase, { recursive: true });
    const dest = join(work, 'dest');
    const externalTarget = join(work, 'shared-target');
    const mockRun = (cmd, args, opts) => {
      if (cmd === 'cargo') return { status: 0, stdout: 'cargo 1.0.0\n', stderr: '' };
      if (cmd === 'bun') return { status: 0, stdout: '1.4.5\n', stderr: '' };
      return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
    };

    // 1. 构建前拦截：targetDir 落在 showcase 内
    let cargoCalled = false;
    await assert.rejects(
      buildRuntime({
        root: repo,
        dest,
        targetDir: join(showcase, 'r3d-target'),
        showcaseDir: showcase,
        run: mockRun,
        spawnFn: async () => { cargoCalled = true; return { code: 0, signal: null, stdout: '', stderr: '' }; },
      }),
      e => e.exitCode === EXIT.FAIL && e.code === 'failure.r3d-target-guard',
    );
    assert.equal(cargoCalled, false, '构建前门禁失败时不得启动 cargo');

    // 2. 构建后拦截：构建过程在 showcase 下泄漏 r3d-target-leak
    await assert.rejects(
      buildRuntime({
        root: repo,
        dest,
        targetDir: externalTarget,
        showcaseDir: showcase,
        run: mockRun,
        spawnFn: async (cmd) => {
          if (cmd === 'cargo') {
            mkdirSync(join(showcase, 'r3d-target-leak'), { recursive: true });
            const relOut = join(externalTarget, 'release');
            mkdirSync(relOut, { recursive: true });
            writeFileSync(join(relOut, binaryFileName()), 'bin');
            writeFileSync(join(relOut, bundleLibName()), 'lib');
            return { code: 0, signal: null, stdout: '', stderr: '' };
          }
          return { code: 0, signal: null, stdout: '', stderr: '' };
        },
      }),
      e => e.exitCode === EXIT.FAIL && e.code === 'failure.r3d-target-guard',
    );

    // 3. 主构建已失败时，post-guard 告警不掩盖原始 cargo-build 错误
    await fsRetryRm(join(showcase, 'r3d-target-leak'), { recursive: true, force: true });
    await assert.rejects(
      buildRuntime({
        root: repo,
        dest,
        targetDir: externalTarget,
        showcaseDir: showcase,
        run: mockRun,
        spawnFn: async (cmd) => {
          if (cmd === 'cargo') {
            mkdirSync(join(showcase, 'r3d-target-leak'), { recursive: true });
            return { code: 101, signal: null, stdout: '', stderr: 'compile err' };
          }
          return { code: 0, signal: null, stdout: '', stderr: '' };
        },
      }),
      e => e.exitCode === EXIT.FAIL && e.code === 'failure.cargo-build',
    );
  } finally {
    await fsRetryRm(work, { recursive: true, force: true });
  }
});
