// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CoreError } from '../kernel/errors.mjs';
import { computeDirectorySha256, createRaeaBackend, resolveRaeaBinary, verifyRaeaD21Lock } from './raea.mjs';

test('D21 RAEA lock verification computes deterministic SHA-256 and fails closed (exitCode=3, HTTP 503) on mismatch or missing binary', async (t) => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-raea-d21-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));

  const raeaSrc = path.join(repo, 'packages/raea');
  const fakeBin = path.join(repo, 'bin/beiming-raea');
  await fs.mkdir(path.join(raeaSrc, 'src'), { recursive: true });
  await fs.mkdir(path.dirname(fakeBin), { recursive: true });
  await fs.writeFile(path.join(raeaSrc, 'Cargo.toml'), '[package]\nname = "raea"\n', 'utf8');
  await fs.writeFile(path.join(raeaSrc, 'src/lib.rs'), 'pub fn tick() -> u32 { 1 }\n', 'utf8');
  await fs.writeFile(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  // 1. 确定性目录 SHA-256 两次计算完全一致
  const sha1 = computeDirectorySha256(raeaSrc);
  const sha2 = computeDirectorySha256(raeaSrc);
  assert.equal(sha1, sha2);
  assert.match(sha1, /^sha256:[0-9a-f]{64}$/);

  const lockPath = path.join(repo, 'runtime.lock.json');
  await fs.writeFile(lockPath, JSON.stringify({
    schemaVersion: 2,
    sourceDir: 'packages/raea',
    binaryName: 'beiming-raea',
    sourceTree: sha1,
  }), 'utf8');

  // 2. resolveRaeaBinary 默认解析 BEIMING_RAEA_BIN，支持调用方注入自定义兼容键列表
  assert.equal(resolveRaeaBinary({ BEIMING_RAEA_BIN: '/a' }), '/a');
  assert.equal(resolveRaeaBinary({ CUSTOM_BIN: '/b' }, ['BEIMING_RAEA_BIN', 'CUSTOM_BIN']), '/b');
  assert.equal(resolveRaeaBinary({}), null);

  // 3. 锁一致 + 二进制存在 -> PASS（支持默认 <repo>/runtime.lock.json 与显式 lockPath）
  const ok = verifyRaeaD21Lock({ env: { BEIMING_RAEA_BIN: fakeBin }, repoRoot: repo });
  assert.equal(ok.ok, true);
  assert.equal(ok.binaryPath, fakeBin);
  assert.equal(ok.sourceTreeSha256, sha1);

  // 4. 缺失二进制 -> Fail-Closed ENV_BACKEND_UNAVAILABLE (exitCode=3, HTTP 503)
  assert.throws(
    () => verifyRaeaD21Lock({ env: {}, repoRoot: repo, lockPath }),
    (err) => err instanceof CoreError && err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3 && err.httpStatus === 503,
  );
  const missingBackend = createRaeaBackend({ env: {}, repoRoot: repo, lockPath });
  await assert.rejects(
    () => missingBackend.open({ id: 's1' }),
    (err) => err instanceof CoreError && err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3 && err.httpStatus === 503,
  );

  // 5. 篡改 packages/raea 源码导致哈希漂移 -> Fail-Closed ENV_BACKEND_UNAVAILABLE (exitCode=3, HTTP 503)
  await fs.writeFile(path.join(raeaSrc, 'src/lib.rs'), 'pub fn tick() -> u32 { 2 }\n', 'utf8');
  assert.throws(
    () => verifyRaeaD21Lock({ env: { BEIMING_RAEA_BIN: fakeBin }, repoRoot: repo, lockPath }),
    (err) => err instanceof CoreError && err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3 && err.httpStatus === 503,
  );
  const driftedBackend = createRaeaBackend({ env: { BEIMING_RAEA_BIN: fakeBin }, repoRoot: repo, lockPath });
  await assert.rejects(
    () => driftedBackend.open({ id: 's1' }),
    (err) => err instanceof CoreError && err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3 && err.httpStatus === 503,
  );

  // 6. runtime.lock.json 写错哈希 -> Fail-Closed ENV_BACKEND_UNAVAILABLE (exitCode=3, HTTP 503)
  await fs.writeFile(lockPath, JSON.stringify({
    schemaVersion: 2,
    sourceDir: 'packages/raea',
    sourceTree: `sha256:${'0'.repeat(64)}`,
  }), 'utf8');
  assert.throws(
    () => verifyRaeaD21Lock({ env: { BEIMING_RAEA_BIN: fakeBin }, repoRoot: repo, lockPath }),
    (err) => err instanceof CoreError && err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3 && err.httpStatus === 503,
  );
});
