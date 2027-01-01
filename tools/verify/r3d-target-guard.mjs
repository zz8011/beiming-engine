#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 必红门禁：校验 showcase 目录未被 r3d target/ 或 r3d-target* 污染，且生效的 target-dir 未落在 showcase 内（含 symlink 逃逸）。

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findShowcaseDir, inspectR3dTargetGuard, resolveR3dTargetDir } from '../../engine/native/r3d-target.mjs';

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function requireCliValue(flag, val) {
  if (typeof val !== 'string' || !val.trim() || val.trim().startsWith('-')) {
    throw Object.assign(new Error(`参数 ${flag} 缺少合法值`), { exitCode: 2 });
  }
  return val.trim();
}

function parseCli(argv) {
  const opts = { showcaseDir: null, targetDir: null, repoRoot: DEFAULT_REPO_ROOT, checkRepoTarget: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--check-repo-target') opts.checkRepoTarget = true;
    else if (a === '--showcase-dir') opts.showcaseDir = requireCliValue('--showcase-dir', argv[++i]);
    else if (a.startsWith('--showcase-dir=')) opts.showcaseDir = requireCliValue('--showcase-dir', a.slice(15));
    else if (a === '--target-dir') opts.targetDir = requireCliValue('--target-dir', argv[++i]);
    else if (a.startsWith('--target-dir=')) opts.targetDir = requireCliValue('--target-dir', a.slice(13));
    else if (a === '--repo-root') opts.repoRoot = requireCliValue('--repo-root', argv[++i]);
    else if (a.startsWith('--repo-root=')) opts.repoRoot = requireCliValue('--repo-root', a.slice(12));
    else throw Object.assign(new Error(`未知参数：${a}`), { exitCode: 2 });
  }
  return opts;
}

function main() {
  const opts = parseCli(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('用法：node tools/verify/r3d-target-guard.mjs --showcase-dir <目录> [--target-dir <目录>] [--repo-root <目录>] [--check-repo-target] [--json]\n');
    return 0;
  }
  const showcaseDir = opts.showcaseDir || findShowcaseDir(process.cwd(), { env: process.env });
  const targetDir = opts.targetDir || resolveR3dTargetDir({ env: process.env, platform: process.platform }).targetDir;
  const result = inspectR3dTargetGuard({ showcaseDir, targetDir, repoRoot: opts.repoRoot, checkRepoTarget: opts.checkRepoTarget, platform: process.platform });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`[r3d-target-guard] ${result.verdict} | checkedSamples=${result.checkedSamples} | showcase=${result.showcaseDir ?? '<missing>'} | target=${result.targetDir ?? '<none>'}\n`);
    for (const v of result.violations) process.stderr.write(`  - [${v.code}] ${v.message}\n`);
  }
  return result.verdict === 'PASS' ? 0 : (result.checkedSamples === 0 ? 2 : 4);
}

try {
  process.exitCode = main();
} catch (err) {
  process.stderr.write(`${err.message}\n`);
  process.exitCode = Number.isInteger(err.exitCode) ? err.exitCode : 2;
}
