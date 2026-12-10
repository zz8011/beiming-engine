// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkPosixPermissions, checkRuntimeLock, formatDoctorReport, generateMcpConfig, runDoctor } from './doctor.mjs';

test('doctor detects insecure POSIX permissions (mode & 0o077 !== 0) and passes 0o700/0o600', async (t) => {
  if (process.platform === 'win32') return;
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-doctor-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));

  const homeDir = path.join(base, 'home');
  const tokenFile = path.join(homeDir, 'token');
  await fs.mkdir(homeDir, { mode: 0o755 });
  await fs.chmod(homeDir, 0o755);
  await fs.writeFile(tokenFile, 'secret-token', { mode: 0o644 });
  await fs.chmod(tokenFile, 0o644);

  const badHome = await checkPosixPermissions(homeDir, { expectedMode: 0o700, label: 'home' });
  const badToken = await checkPosixPermissions(tokenFile, { expectedMode: 0o600, label: 'token' });
  assert.equal(badHome.ok, false);
  assert.equal(badHome.code, 'INSECURE_PERMISSIONS');
  assert.equal(badToken.ok, false);
  assert.equal(badToken.code, 'INSECURE_PERMISSIONS');

  const badReport = await runDoctor({
    homeDir,
    env: {},
    probeBinary: () => ({ available: true, version: 'mock 7.0' }),
  });
  assert.equal(badReport.ok, false);
  assert.ok(badReport.errors.some((e) => e.id === 'perm.home'));
  assert.ok(badReport.errors.some((e) => e.id === 'perm.token'));

  await fs.chmod(homeDir, 0o700);
  await fs.chmod(tokenFile, 0o600);
  const okReport = await runDoctor({
    homeDir,
    env: {},
    probeBinary: () => ({ available: true, version: 'mock 7.0' }),
  });
  assert.equal(okReport.ok, true);
  assert.equal(okReport.errors.length, 0);
});

test('doctor validates D21 runtime.lock.json hash mismatch and emits host-path-free .mcp.json', async (t) => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-d21-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));

  const lockPath = path.join(repo, 'runtime.lock.json');
  await fs.writeFile(lockPath, JSON.stringify({ sourceTree: 'sha256:abc123' }), 'utf8');

  const match = await checkRuntimeLock(repo, { expectedSourceTree: 'sha256:abc123' });
  assert.equal(match.ok, true);

  const mismatch = await checkRuntimeLock(repo, { expectedSourceTree: 'sha256:deadbeef', lockPath });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'ENV_BACKEND_UNAVAILABLE');
  assert.equal(mismatch.exitCode, 3);

  const cfg = generateMcpConfig();
  assert.deepEqual(cfg, {
    mcpServers: {
      beiming: { command: 'node', args: ['core/api/cli.mjs', 'mcp', 'connect'] },
    },
  });
  const text = formatDoctorReport({ format: 'doctor/1.0', ok: true, checks: [], errors: [], warnings: [], mcpConfig: cfg }, { json: true });
  assert.equal(JSON.parse(text).mcpConfig.mcpServers.beiming.command, 'node');
});

test('doctor fails closed (ENV_BACKEND_UNAVAILABLE) when expectedSourceTree is required but the lock is missing', async (t) => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-d21-missing-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));

  // 显式要求 expectedSourceTree 且锁文件缺失：不得 Fail-Open 为 optional-absent。
  const missing = await checkRuntimeLock(repo, { expectedSourceTree: 'sha256:abc123' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'ENV_BACKEND_UNAVAILABLE');
  assert.equal(missing.exitCode, 3);

  // repoRoot 为空且 lockPath 非绝对路径、显式要求 expectedSourceTree：不得 Fail-Open 为 skipped。
  const noRoot = await checkRuntimeLock(null, { expectedSourceTree: 'sha256:abc123' });
  assert.equal(noRoot.ok, false);
  assert.equal(noRoot.code, 'ENV_BACKEND_UNAVAILABLE');
  assert.equal(noRoot.exitCode, 3);
});

test('doctor fails closed on symlinked credential paths (dangling and valid external target)', async (t) => {
  if (process.platform === 'win32') return;
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-doctor-symlink-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));

  // 悬空 symlink：指向不存在目标，fs.stat 跟随会 ENOENT 绕过。
  const dangling = path.join(base, 'dangling');
  await fs.symlink(path.join(base, 'does-not-exist'), dangling);
  const danglingCheck = await checkPosixPermissions(dangling, { expectedMode: 0o700, label: 'home' });
  assert.equal(danglingCheck.ok, false);
  assert.equal(danglingCheck.code, 'INSECURE_PERMISSIONS');
  assert.equal(danglingCheck.status, 'symlink');

  // 有效目标 symlink：指向外部 0600 文件，fs.stat 跟随会误判为安全。
  const external = path.join(base, 'external-secret');
  await fs.writeFile(external, 'secret', { mode: 0o600 });
  await fs.chmod(external, 0o600);
  const tokenLink = path.join(base, 'token-link');
  await fs.symlink(external, tokenLink);
  const tokenLinkCheck = await checkPosixPermissions(tokenLink, { expectedMode: 0o600, label: 'token' });
  assert.equal(tokenLinkCheck.ok, false);
  assert.equal(tokenLinkCheck.code, 'INSECURE_PERMISSIONS');
  assert.equal(tokenLinkCheck.status, 'symlink');
});

test('doctor reports ENV_RUNTIME_UNSUPPORTED for Node < 22, ENV_INVALID for bad config, and fails on malformed/non-object runtime.lock.json', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-doctor-neg-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const probeBinary = () => ({ available: true, version: 'mock 7.0' });

  const oldNode = await runDoctor({ homeDir: path.join(base, 'home'), env: {}, nodeVersion: '20.11.0', probeBinary });
  assert.equal(oldNode.ok, false);
  assert.equal(oldNode.errors.find((e) => e.id === 'env.node')?.code, 'ENV_RUNTIME_UNSUPPORTED');

  const badEnv = await runDoctor({ homeDir: path.join(base, 'home'), env: { BEIMING_GPU: 'invalid-gpu-mode' }, probeBinary });
  assert.equal(badEnv.ok, false);
  assert.equal(badEnv.errors.find((e) => e.id === 'env.config')?.code, 'ENV_INVALID');

  for (const [name, raw] of [['bad.json', '{not-json'], ['arr.json', '[]'], ['str.json', '"s"'], ['null.json', 'null'], ['num.json', '42']]) {
    const lockPath = path.join(base, name);
    await fs.writeFile(lockPath, raw, 'utf8');
    const res = await checkRuntimeLock(base, { lockPath });
    assert.deepEqual([res.ok, res.code, res.exitCode], [false, 'ENV_BACKEND_UNAVAILABLE', 3], `lock ${name} must fail`);
  }
});
