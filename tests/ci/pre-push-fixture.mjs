import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { collectFiles, planChecks, runChecks } from '../../tools/pre-push-check.mjs';
import { REPO } from './helpers.mjs';

export const policy = JSON.parse(fs.readFileSync(path.join(REPO, '.orca/track-policy.json'), 'utf8'));
export const tempGit = root => (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();

// 这 5 项恒定扫描真实 REPO 而非临时 fixture root，已在 pre-push-policy.test.mjs 的
// 「主命令端到端」用例中全量实跑验证；隔离单测跳过它们以避免每次 runChecks 重复耗费 ~15–20s。
const REPO_GLOBAL_JOB_LABELS = new Set([
  '架构守卫',
  '文件级环检',
  'CI 分流单测',
  '版本与插件清单',
  '发行包清单',
]);

export function runScopedChecks(ctx, opts) {
  const {
    root = REPO,
    env = process.env,
    files = collectFiles(root, env),
    eslintOk = fs.existsSync(path.join(REPO, 'node_modules/eslint/bin/eslint.js')),
    pythonBin,
    withAffected = false,
  } = opts;
  const mjs = files.files.filter(f => f.endsWith('.mjs'));
  const py = files.files.filter(f => f.endsWith('.py'));
  const planned = planChecks({
    staged: files.staged,
    pushed: files.pushed,
    deleted: files.deleted ?? [],
    stagedBlobs: files.stagedBlobs ?? null,
    pushedBlobs: files.pushedBlobs,
    base: files.base,
    mjs,
    py,
    eslintOk,
    pythonBin,
    withAffected,
    error: files.error,
    root,
  });
  const jobs = planned.filter(j => !REPO_GLOBAL_JOB_LABELS.has(j.label));
  if (planned.length - jobs.length !== REPO_GLOBAL_JOB_LABELS.size) {
    const matched = new Set(planned.map(j => j.label));
    const missing = [...REPO_GLOBAL_JOB_LABELS].filter(l => !matched.has(l));
    throw new Error(`REPO_GLOBAL_JOB_LABELS 与 planChecks 不一致，缺少：${missing.join('、')}`);
  }
  return runChecks(ctx, { ...opts, root, env, files, eslintOk, jobs });
}
