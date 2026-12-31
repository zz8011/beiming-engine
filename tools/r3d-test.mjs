#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 统一执行 packages/r3d 的 cargo test：与 engine/native/runtime.mjs 共用单一 target 目录，并在退出前强制执行 showcase 防污染门禁。

import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertR3dTargetGuard, assertTargetOutsideRepo, buildR3dCargoEnv, findShowcaseDir, resolveR3dTargetDir } from '../engine/native/r3d-target.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function requireCliValue(flag, val, { positiveInt = false } = {}) {
  if (typeof val !== 'string' || !val.trim() || val.trim().startsWith('-')) {
    throw Object.assign(new Error(`参数 ${flag} 缺少合法值`), { exitCode: 2 });
  }
  const trimmed = val.trim();
  if (positiveInt && !/^[1-9]\d*$/.test(trimmed)) {
    throw Object.assign(new Error(`参数 ${flag} 必须为正整数：${trimmed}`), { exitCode: 2 });
  }
  return trimmed;
}

function parseCli(argv) {
  const opts = { targetDir: null, showcaseDir: null, release: false, jobs: null, keepDebuginfo: false, dryRun: false, json: false, help: false, cargoArgs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { opts.cargoArgs.push('--', ...argv.slice(i + 1)); break; }
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--release') opts.release = true;
    else if (a === '--debug') opts.release = false;
    else if (a === '--keep-debuginfo') opts.keepDebuginfo = true;
    else if (a === '--target-dir') opts.targetDir = requireCliValue('--target-dir', argv[++i]);
    else if (a.startsWith('--target-dir=')) opts.targetDir = requireCliValue('--target-dir', a.slice(13));
    else if (a === '--showcase-dir') opts.showcaseDir = requireCliValue('--showcase-dir', argv[++i]);
    else if (a.startsWith('--showcase-dir=')) opts.showcaseDir = requireCliValue('--showcase-dir', a.slice(15));
    else if (a === '--jobs' || a === '-j') opts.jobs = requireCliValue(a, argv[++i], { positiveInt: true });
    else if (a.startsWith('--jobs=')) opts.jobs = requireCliValue('--jobs', a.slice(7), { positiveInt: true });
    else if (a.startsWith('-j=')) opts.jobs = requireCliValue('-j', a.slice(3), { positiveInt: true });
    else opts.cargoArgs.push(a);
  }
  return opts;
}

function main() {
  const opts = parseCli(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('用法：node tools/r3d-test.mjs [--target-dir <目录>] [--showcase-dir <目录>] [--release|--debug] [--jobs <n>] [--keep-debuginfo] [--dry-run] [--json] [-p <crate> ...] [-- <test-args>]\n');
    return 0;
  }
  const { targetDir, source } = resolveR3dTargetDir({ explicitTargetDir: opts.targetDir, env: process.env, platform: process.platform });
  const showcaseDir = opts.showcaseDir
    ? resolve(opts.showcaseDir)
    : (findShowcaseDir(process.cwd(), { env: process.env }) || findShowcaseDir(REPO_ROOT, { env: process.env }));
  const cargoEnv = buildR3dCargoEnv(process.env, { platform: process.platform, targetDir, keepDebuginfo: opts.keepDebuginfo });
  const cargoArgs = ['test', '--target-dir', targetDir, ...(opts.release ? ['--release'] : []), ...(opts.jobs ? ['--jobs', String(opts.jobs)] : []), ...opts.cargoArgs];
  const cwd = join(REPO_ROOT, 'packages', 'r3d');

  assertTargetOutsideRepo(targetDir, REPO_ROOT, { platform: process.platform });
  if (showcaseDir) assertR3dTargetGuard({ showcaseDir, targetDir, platform: process.platform });
  if (opts.dryRun) {
    const payload = {
      dryRun: true, cwd, command: 'cargo', args: cargoArgs, targetDir, targetSource: source, showcaseDir: showcaseDir || null,
      env: { CARGO_TARGET_DIR: cargoEnv.CARGO_TARGET_DIR, CARGO_PROFILE_RELEASE_DEBUG: cargoEnv.CARGO_PROFILE_RELEASE_DEBUG ?? null, CARGO_PROFILE_RELEASE_STRIP: cargoEnv.CARGO_PROFILE_RELEASE_STRIP ?? null },
    };
    process.stdout.write(opts.json ? `${JSON.stringify(payload, null, 2)}\n` : `[r3d-test dry-run] target=${targetDir} (${source})\ncmd: cargo ${cargoArgs.join(' ')}\n`);
    return 0;
  }

  let exitCode;
  let primaryErr = null;
  try {
    const res = spawnSync('cargo', cargoArgs, { cwd, env: cargoEnv, stdio: 'inherit', windowsHide: true });
    if (res.error) throw res.error;
    exitCode = res.status ?? 1;
  } catch (err) {
    primaryErr = err;
    throw err;
  } finally {
    if (showcaseDir) {
      if (primaryErr || (exitCode !== undefined && exitCode !== 0)) {
        try { assertR3dTargetGuard({ showcaseDir, targetDir, platform: process.platform }); } catch (guardErr) {
          process.stderr.write(`${guardErr.message}\n`);
        }
      } else {
        assertR3dTargetGuard({ showcaseDir, targetDir, platform: process.platform });
      }
    }
  }
  return exitCode;
}

try {
  process.exitCode = main();
} catch (err) {
  process.stderr.write(`${err.message}\n`);
  process.exitCode = Number.isInteger(err.exitCode) ? err.exitCode : 1;
}
