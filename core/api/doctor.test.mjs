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

  const lockDir = path.join(repo, 'engine/native');
  await fs.mkdir(lockDir, { recursive: true });
  await fs.writeFile(path.join(lockDir, 'runtime.lock.json'), JSON.stringify({ sourceTree: 'sha256:abc123' }), 'utf8');

  const match = await checkRuntimeLock(repo, { expectedSourceTree: 'sha256:abc123' });
  assert.equal(match.ok, true);

  const mismatch = await checkRuntimeLock(repo, { expectedSourceTree: 'sha256:deadbeef' });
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
