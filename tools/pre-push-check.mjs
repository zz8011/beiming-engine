#!/usr/bin/env node
// 北冥仓库 · 推送前双档硬包（Fail-Closed）：默认快档与 --with-affected 变更域快测档，任一条不过、或总耗时超预算，都退出 4。
//   node tools/pre-push-check.mjs [--budget-ms <毫秒>] [--with-affected]
//   npm run check:pre-push [-- --budget-ms <毫秒>] [--with-affected]
// 纯 Node、零第三方依赖；不 import beiming/（守 no-reverse-import），架构守卫按子进程跑。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { classifyCiPaths, routeChanges } from '../tests/ci/ci-filter.mjs';
import { which } from './env/lib/proc.mjs';
import { candidates as pyCandidates } from '../core/foundation/python.mjs';
import { CliError, defineCommand, isMain, runCli } from '../core/foundation/cli.mjs';
import { groupAlive } from '../core/foundation/proc.mjs';
import { runRules as runEnvRules } from './repo-check/rules/env/index.mjs';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POLICY = '.orca/track-policy.json';
const FORBIDDEN = '.orca/bot-tools.json';
const PRE_PUSH_CMD = 'npm run check:pre-push';
/** 默认快档硬超时 15000ms；--budget-ms 可调。 */
export const DEFAULT_BUDGET_MS = 15000;
/** --with-affected 变更域快测档默认硬超时 60000ms（显式传 --budget-ms 时以用户指定为准）。 */
export const DEFAULT_AFFECTED_BUDGET_MS = 60000;
/** 快轨软告警线：总耗时超过它只记 slowWarning（stderr 一条警告 + 信封 warnings），不影响退出码。 */
export const WARN_MS = 3000;
const GIT_TIMEOUT_MS = 10000;
const ESLINT = 'node_modules/eslint/bin/eslint.js';
const CHANGELOG = 'tests/ci/changelog.mjs';
const REPO_CHECK = 'tools/repo-check.mjs';
const ENV_SPEC = 'tools/env/spec.json';
const ENV_DOC = 'docs/ENVIRONMENT.md';
const ENV_REGISTRY_FILES = [REPO_CHECK, ENV_SPEC, ENV_DOC];
const ENV_SCAN_RE = /^(beiming|engine|tools|routes|examples|audio|src|lab|\.githooks)\/|^[^/]+\.sh$/;
const ENV_CODE_EXT_RE = /\.(mjs|cjs|js|ts|tsx|py|sh|rs)$/;
const ENV_TEST_FILE_RE = /\.test\.(mjs|cjs|js|ts|tsx)$|(?:^|\/)test_[^/]+\.py$|\/tests\//;
const RUN_TESTS = 'tools/run-tests.mjs';
const CORE_SPLIT = 'tools/release/check-core-render-split.mjs';
const CORE_SPLIT_CARGO = 'beiming/sources/core/path/Cargo.toml';
const CORE_SPLIT_SRC = 'beiming/sources/core/path/src';
const CORE_SPLIT_DIR = 'beiming/sources/core/path';
const CORE_SPLIT_TRACKED = [CORE_SPLIT, CORE_SPLIT_CARGO, CORE_SPLIT_SRC];
const ENV_VARS_TRIGGER_RE = /\.(?:mjs|cjs|js|ts|tsx|py|sh|rs|json|ya?ml|toml)$|^docs\/ENVIRONMENT\.md$/i;
/** 无浏览器、无 FFmpeg、无可选外部运行时且 0 skip 的纯 Node 轻量测试域（--with-affected 白名单）。 */
export const LIGHT_NODE_DOMAINS = Object.freeze(['assets', 'governance', 'lab', 'routes']);
const LIGHT_NODE_SET = new Set(LIGHT_NODE_DOMAINS);
const KINDS = ['command-exit', 'test-count', 'diff-stat', 'log-excerpt'];
/** Track 1 的上限（docs/dev-pre-push-and-gpu-smoke.md）：策略里的值只能等于或低于它，调高即视为放宽轨道。 */
const TRACK1_MAX = { max_files: 5, max_loc: 250, max_imports: 3 };
/** 红线正则必须命中的代表路径：正则被改窄、漏掉核心目录时拒绝。 */
const REDLINE_MUST_HIT = ['core/kernel/time.mjs', 'beiming/kernel/guard.mjs', 'beiming/api/x.mjs', 'beiming/jobs/x.mjs', 'beiming/sources/core/x.mjs', '.github/workflows/ci.yml', 'tests/ci/shards.mjs', 'tests/ci/ci-plan.test.mjs', 'tests/ci/ci-filter.mjs'];

// 校验统一派单器的轨道策略：任何缺失、类型不对、正则不合法或被弱化、预算超限都算错误（Fail-Closed，不做「大概是」的兜底）。
export function validateTrackPolicy(root = REPO) {
  const errors = [];
  const bad = m => errors.push(m);
  const obj = (v, n) => { if (!v || typeof v !== 'object' || Array.isArray(v)) bad(`${n} 须为对象`); return v && typeof v === 'object' ? v : {}; };
  const posInt = (v, n, max = Infinity) => { if (!Number.isInteger(v) || v < 1 || v > max) bad(`${n} 须为 1–${max} 的整数`); };
  const strList = (v, n) => { if (!Array.isArray(v) || !v.length || v.some(x => typeof x !== 'string' || !x)) bad(`${n} 须为非空字符串数组`); };
  const regex = (v, n) => { if (typeof v !== 'string' || !v) { bad(`${n} 须为非空字符串`); return null; } try { return new RegExp(v); } catch { bad(`${n} 不是合法正则`); return null; } };
  if (fs.existsSync(path.join(root, FORBIDDEN))) bad(`${FORBIDDEN} 不允许存在：统一派单器只读 ${POLICY}`);
  const file = path.join(root, POLICY);
  if (!fs.existsSync(file)) { bad(`缺少 ${POLICY}`); return { ok: false, errors }; }
  let p;
  try { p = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { bad(`${POLICY} 不是合法 JSON：${e.message}`); return { ok: false, errors }; }
  const t1 = obj(p.track1, 'track1');
  for (const [k, max] of Object.entries(TRACK1_MAX)) posInt(t1[k], `track1.${k}`, max);
  strList(p.track3_whitelist, 'track3_whitelist');
  const redline = regex(p.redline_regex, 'redline_regex');
  if (redline) { const miss = REDLINE_MUST_HIT.filter(f => !redline.test(f)); if (miss.length) bad(`redline_regex 被弱化：没命中红线路径 ${miss.join('、')}`); }
  if (!Array.isArray(p.semantic_triggers) || !p.semantic_triggers.length) bad('semantic_triggers 须为非空数组');
  else p.semantic_triggers.forEach((t, i) => { const o = obj(t, `semantic_triggers[${i}]`); if (typeof o.id !== 'string' || !o.id) bad(`semantic_triggers[${i}].id 须为非空字符串`); regex(o.pattern, `semantic_triggers[${i}].pattern`); });
  const tb = obj(p.track_budgets, 'track_budgets');
  const b1 = obj(tb.track1, 'track_budgets.track1'), b2 = obj(tb.track2, 'track_budgets.track2'), b3 = obj(tb.track3, 'track_budgets.track3');
  if (b1.multi_candidate_fan_out !== 0) bad('track_budgets.track1.multi_candidate_fan_out 须为 0（Track 1 不做多候选扇出）');
  posInt(b2.max_candidates, 'track_budgets.track2.max_candidates', 3);
  if (b2.max_depth !== 1) bad('track_budgets.track2.max_depth 须为 1（只读 / 测试扇出只展开一层）');
  posInt(b3.max_candidates, 'track_budgets.track3.max_candidates', 3);
  posInt(b3.time_cap_hours, 'track_budgets.track3.time_cap_hours', 48);
  if (p.pre_push_cmd !== PRE_PUSH_CMD) bad(`pre_push_cmd 须为 ${PRE_PUSH_CMD}`);
  const env = obj(p.blind_judge_envelope, 'blind_judge_envelope');
  if (env.max_evidences !== 4) bad('blind_judge_envelope.max_evidences 须为 4');
  const kinds = env.allowed_kinds;
  // 四项硬证据必须互不重复：同一个证据交四遍不算信封（Set 去重后不足四项即拒绝）
  if (!Array.isArray(kinds) || kinds.length !== 4 || new Set(kinds).size !== 4 || kinds.some(k => !KINDS.includes(k))) bad(`blind_judge_envelope.allowed_kinds 须为互不重复的四项硬证据：${KINDS.join(' / ')}`);
  return { ok: errors.length === 0, errors };
}

const tail = out => out.trim().split('\n').filter(Boolean).pop() ?? '';
/** node --test 的结论行（ℹ pass 10 / # pass 10）累加 → { pass, fail, skipped }；没有结论行的输出三项都是 undefined。 */
export const testCounts = out => {
  const c = {};
  for (const m of out.matchAll(/^(?:ℹ |# )(pass|fail|skipped) (\d+)$/gm)) c[m[1]] = (c[m[1]] ?? 0) + Number(m[2]);
  return c;
};
/** CI 分流单测与变更域快测的通过条件：退出码 0 还不够，pass 要大于 0，fail 与 skipped 都必须是 0。 */
export const ciPassed = c => c.pass > 0 && !c.fail && !c.skipped;
const affectedPassed = (c, out = '') => ciPassed(c) && !/\d+\s*组因环境跳过/.test(out);

// ───────────────────────── 待检文件：暂存区 ∪ 待推送提交 ─────────────────────────

// 一条只读 git 查询，输出按 \0 切成文件名（-z：中文、空格文件名不被转义或拆开）。git 失败时 ok=false 并带原因，由调用方 Fail-Closed。
export function gitFiles(args, { cwd = REPO, spawnGit = spawnSync } = {}) {
  const r = spawnGit('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (r.error) return { ok: false, files: [], error: r.error.code === 'ENOENT' ? '找不到 git 命令' : `git ${args[0]} 没跑完：${r.error.message}` };
  if (r.status !== 0) return { ok: false, files: [], error: `git ${args.join(' ')} 退出码 ${r.status}：${(r.stderr?.toString() ?? '').trim().split('\n').pop() ?? ''}` };
  return { ok: true, files: r.stdout.toString('utf8').split('\0').filter(Boolean), error: null };
}

const SAFE_BASE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

function safeBaseRef(env) {
  const ref = env?.GITHUB_BASE_REF;
  if (typeof ref !== 'string' || !SAFE_BASE_REF_RE.test(ref)) return null;
  if (ref.includes('..') || ref.includes('//') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.lock')) return null;
  if (ref.split('/').some(seg => seg.startsWith('.') || seg.endsWith('.') || seg.endsWith('.lock'))) return null;
  return ref;
}

/** 待推送提交的基点：有上游取 @{u}，否则优先 origin/<GITHUB_BASE_REF>（合规分支名），再退回 origin/main；都没有（本地新分支、CI 的浅克隆）时返回 null，只查暂存区。 */
export function pushBase(root = REPO, env = process.env) {
  const baseRef = safeBaseRef(env);
  const refs = ['@{u}'];
  if (baseRef) {
    const candidate = `refs/remotes/origin/${baseRef}`;
    if (candidate !== 'refs/remotes/origin/main') refs.push(candidate);
  }
  refs.push('refs/remotes/origin/main');
  for (const ref of refs) {
    const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: root, timeout: GIT_TIMEOUT_MS, encoding: 'utf8', windowsHide: true });
    if (!r.error && r.status === 0 && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(r.stdout.trim())) return { ref, sha: r.stdout.trim() };
  }
  return null;
}

/** 解析 git --raw -z 输出：返回普通文件 blob 清单（按 file+sha 去重）与全部非删除文件路径列表。 */
function parseRawBlobs(buf) {
  const tokens = buf.toString('utf8').split('\0');
  const entries = [], files = [], seenEntry = new Set(), seenFile = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const header = tokens[i].replace(/^\n+/, '');
    if (!header || !header.startsWith(':')) continue;
    const file = tokens[++i];
    if (!file) break;
    if (!seenFile.has(file)) { seenFile.add(file); files.push(file); }
    const colons = /^:+/.exec(header)[0].length;
    const fields = header.slice(colons).trim().split(' ');
    const mode = fields[colons];
    const sha = fields[2 * colons + 1];
    if (!mode || mode === '000000' || mode === '160000' || !sha || /^0+$/.test(sha)) continue;
    const key = `${file}\0${sha}`;
    if (seenEntry.has(key)) continue;
    seenEntry.add(key);
    entries.push({ file, mode, sha });
  }
  return { entries, files };
}

/** 枚举暂存区变更文件与 blob（git diff --cached --raw -z），与 collectPushBlobs 口径一致。 */
function collectStagedBlobs(root = REPO) {
  const r = spawnSync('git', ['diff', '--cached', '--raw', '--no-renames', '--no-abbrev', '-z', '--diff-filter=ACMR'], {
    cwd: root, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  if (r.error) return { ok: false, entries: [], files: [], error: r.error.code === 'ENOENT' ? '找不到 git 命令' : `git diff 没跑完：${r.error.message}` };
  if (r.status !== 0) return { ok: false, entries: [], files: [], error: `git diff --cached 退出码 ${r.status}：${(r.stderr?.toString() ?? '').trim().split('\n').pop() ?? ''}` };
  const parsed = parseRawBlobs(r.stdout);
  return { ok: true, entries: parsed.entries, files: parsed.files, error: null };
}

/** 枚举 <基点>..HEAD 每一笔待推提交的变更文件与 blob（含中间提交新增后又被后续提交删除或还原的违规内容）。 */
export function collectPushBlobs(base, root = REPO) {
  if (!base) return { ok: true, entries: [], files: [], error: null };
  const r = spawnSync('git', ['log', '--raw', '-c', '--root', '--no-renames', '--no-abbrev', '-z', '--diff-filter=ACMR', '--format=', `${base.sha}..HEAD`], {
    cwd: root, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  if (r.error) return { ok: false, entries: [], files: [], error: r.error.code === 'ENOENT' ? '找不到 git 命令' : `git log 没跑完：${r.error.message}` };
  if (r.status !== 0) return { ok: false, entries: [], files: [], error: `git log ${base.ref}..HEAD 退出码 ${r.status}：${(r.stderr?.toString() ?? '').trim().split('\n').pop() ?? ''}` };
  const { entries } = parseRawBlobs(r.stdout);
  return { ok: true, entries, files: [...new Set(entries.map(e => e.file))], error: null };
}

/** 把待推提交里的 (file, blob) 划成尽量少的无路径冲突快照层（自动去重并与可选 exclude 集合中完全相同的 (file, sha) 跳过，不削弱中间提交违规拦截）。 */
export function partitionBlobs(entries, exclude = null) {
  const skip = new Set(Array.isArray(exclude) ? exclude.map(e => `${e.file}\0${e.sha}`) : []);
  const layers = [];
  for (const entry of entries) {
    const key = `${entry.file}\0${entry.sha}`;
    if (skip.has(key)) continue;
    skip.add(key);
    let layer = layers.find(m => {
      if (m.has(entry.file)) return false;
      for (const k of m.keys()) {
        if (entry.file.startsWith(`${k}/`) || k.startsWith(`${entry.file}/`)) return false;
      }
      return true;
    });
    if (!layer) { layer = new Map(); layers.push(layer); }
    layer.set(entry.file, entry);
  }
  return layers.map(m => [...m.values()]);
}

/** 待检文件：暂存区（git diff --cached）与待推送提交（git diff <基点>...HEAD）的去重并集，另带删除路径清单与暂存区 / <基点>..HEAD 逐提交 blob 清单。
 *  error 非空表示有一步 git 读不到（不能当成「没有文件」放过去）。 */
export function collectFiles(root = REPO, env = process.env) {
  const base = pushBase(root, env);
  const staged = collectStagedBlobs(root);
  const stagedDeleted = gitFiles(['diff', '--cached', '--name-only', '--no-renames', '-z', '--diff-filter=D'], { cwd: root });
  const pushed = base ? gitFiles(['diff', '--name-only', '-z', '--diff-filter=ACMR', `${base.sha}...HEAD`], { cwd: root }) : { ok: true, files: [], error: null };
  const pushedDeleted = base ? gitFiles(['diff', '--name-only', '--no-renames', '-z', '--diff-filter=D', `${base.sha}...HEAD`], { cwd: root }) : { ok: true, files: [], error: null };
  const pushedBlobs = base ? collectPushBlobs(base, root) : { ok: true, entries: [], files: [], error: null };
  const error = [
    staged.error && `读不到暂存区：${staged.error}`,
    stagedDeleted.error && `读不到暂存区删除文件：${stagedDeleted.error}`,
    pushed.error && `读不到待推送提交（${base.ref}...HEAD）：${pushed.error}`,
    pushedDeleted.error && `读不到待推送删除文件（${base.ref}...HEAD）：${pushedDeleted.error}`,
    pushedBlobs.error && `读不到待推送提交历史（${base.ref}..HEAD）：${pushedBlobs.error}`,
  ].filter(Boolean).join('；') || null;
  const deleted = [...new Set([...stagedDeleted.files, ...pushedDeleted.files])];
  return { base, staged: staged.files, stagedBlobs: staged.entries, pushed: pushed.files, pushedBlobs: pushedBlobs.entries, deleted, files: [...new Set([...staged.files, ...pushed.files])], error };
}

const rmDirSafe = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

function stripGitEnv() {
  return Object.fromEntries(Object.entries(childEnv()).filter(([k]) => !k.toUpperCase().startsWith('GIT_')));
}

function cleanGitEnv(dir, root) {
  return { ...stripGitEnv(), GIT_DIR: dir, GIT_WORK_TREE: root };
}

/** 为多层待推送快照预计算一次只读共享基准：HEAD、公共对象库、merge-base 与基准 index 文件（调用方须在 finally 中 cleanup）。 */
export function preparePushRangeShared(base, root = REPO) {
  const baseEnv = stripGitEnv();
  const git = (args, opts = {}) => spawnSync('git', args, { cwd: root, env: baseEnv, timeout: GIT_TIMEOUT_MS, encoding: 'utf8', windowsHide: true, ...opts });
  const head = git(['rev-parse', 'HEAD']);
  const common = git(['rev-parse', '--git-common-dir']);
  if (head.error || head.status !== 0 || common.error || common.status !== 0) {
    throw new Error(`读不到 HEAD 或 git 公共目录：${(head.stderr || common.stderr || '').trim()}`);
  }
  const headSha = head.stdout.trim();
  const commonObjectsDir = path.resolve(root, common.stdout.trim(), 'objects');
  const mb = git(['merge-base', base.sha, 'HEAD']);
  const baseSha = !mb.error && mb.status === 0 && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(mb.stdout.trim()) ? mb.stdout.trim() : base.sha;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pre-push-base-'));
  try {
    fs.mkdirSync(path.join(baseDir, 'refs'));
    fs.mkdirSync(path.join(baseDir, 'objects', 'info'), { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'HEAD'), `${baseSha}\n`);
    fs.writeFileSync(path.join(baseDir, 'objects', 'info', 'alternates'), `${commonObjectsDir}\n`);
    const env = cleanGitEnv(baseDir, root);
    const tree = git(['read-tree', baseSha], { env });
    if (tree.error || tree.status !== 0) throw new Error(`git read-tree 没成功：${(tree.stderr || tree.error?.message || '').trim()}`);
    const baseIndexPath = path.join(baseDir, 'index');
    return { headSha, commonObjectsDir, baseSha, baseIndexPath, cleanup: () => rmDirSafe(baseDir) };
  } catch (e) {
    rmDirSafe(baseDir);
    throw e;
  }
}

// 给「待推送提交」造一个一次性的 git 目录，让合规扫描的 --staged 正好扫到待推送内容：
//   HEAD 指向 merge-base(基点, HEAD)（无公共祖先时退回基点）、对象库借用本仓库（alternates）；
//   不传 entries 时索引读入当前 HEAD 的树；传 entries（某快照层的 { file, mode, sha } 列表）时以 baseSha 建索引再注入该层 blob，
//   传入 preparePushRangeShared 产出的 shared 时跳过重复 rev-parse / merge-base / read-tree，直接复制只读基准 index 再注入该层 blob；
//   既保留 cases/vendor/ 供来源检查，又能扫到中间提交引入后被后续提交删除或还原的违规内容。
//   工作区与真正的暂存区都不碰；返回 { dir, env }，调用方用完删掉 dir。
export function pushRangeGitdir(base, root = REPO, entries = null, shared = null) {
  const baseEnv = stripGitEnv();
  const git = (args, opts = {}) => spawnSync('git', args, { cwd: root, env: baseEnv, timeout: GIT_TIMEOUT_MS, encoding: 'utf8', windowsHide: true, ...opts });
  let headSha, commonObjectsDir, baseSha;
  if (shared) {
    ({ headSha, commonObjectsDir, baseSha } = shared);
  } else {
    const head = git(['rev-parse', 'HEAD']);
    const common = git(['rev-parse', '--git-common-dir']);
    if (head.error || head.status !== 0 || common.error || common.status !== 0) throw new Error(`读不到 HEAD 或 git 公共目录：${(head.stderr || common.stderr || '').trim()}`);
    headSha = head.stdout.trim();
    commonObjectsDir = path.resolve(root, common.stdout.trim(), 'objects');
    const mb = git(['merge-base', base.sha, 'HEAD']);
    baseSha = !mb.error && mb.status === 0 && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(mb.stdout.trim()) ? mb.stdout.trim() : base.sha;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pre-push-'));
  try {
    fs.mkdirSync(path.join(dir, 'refs'));
    fs.mkdirSync(path.join(dir, 'objects', 'info'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'HEAD'), `${baseSha}\n`);
    fs.writeFileSync(path.join(dir, 'objects', 'info', 'alternates'), `${commonObjectsDir}\n`);
    const env = cleanGitEnv(dir, root);
    if (shared && Array.isArray(entries)) {
      fs.copyFileSync(shared.baseIndexPath, path.join(dir, 'index'));
    } else {
      const treeRef = Array.isArray(entries) ? baseSha : headSha;
      const tree = git(['read-tree', treeRef], { env });
      if (tree.error || tree.status !== 0) throw new Error(`git read-tree 没成功：${(tree.stderr || tree.error?.message || '').trim()}`);
    }
    if (Array.isArray(entries) && entries.length) {
      const input = entries.map(e => `${e.mode} ${e.sha}\t${e.file}\0`).join('');
      const up = git(['update-index', '-z', '--index-info'], { env, input });
      if (up.error || up.status !== 0) throw new Error(`git update-index 没成功：${(up.stderr || up.error?.message || '').trim()}`);
    }
    return { dir, env };
  } catch (e) {
    rmDirSafe(dir);
    throw e;
  }
}

/** 把暂存区（:file）或 HEAD（HEAD:file）里的文件快照物化到临时目录，供 ESLint 只检查真正将提交/推送的内容，不读工作区。 */
export function materializeGitFiles(root, specs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pre-push-lint-'));
  try {
    const input = specs.map(s => s.spec).join('\n') + '\n';
    const r = spawnSync('git', ['-C', root, 'cat-file', '--batch'], {
      input, timeout: GIT_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, windowsHide: true,
    });
    if (r.error) throw new Error(r.error.code === 'ENOENT' ? '找不到 git 命令' : `git cat-file 没跑完：${r.error.message}`);
    if (r.status !== 0) throw new Error(`git cat-file --batch 退出码 ${r.status}：${(r.stderr?.toString() ?? '').trim().split('\n').pop() ?? ''}`);
    const buf = r.stdout;
    let pos = 0;
    const files = [];
    for (const { file, spec } of specs) {
      const nl = buf.indexOf(10, pos);
      if (nl < 0) throw new Error(`git cat-file 输出截断，读不到 ${spec}`);
      const header = buf.subarray(pos, nl).toString('utf8');
      pos = nl + 1;
      if (header.endsWith(' missing')) throw new Error(`快照中找不到待检文件：${spec}`);
      const parts = header.split(' ');
      const size = Number(parts[2]);
      if (parts[1] !== 'blob' || !Number.isInteger(size) || size < 0 || pos + size > buf.length) {
        throw new Error(`快照对象异常（${spec}）：${header}`);
      }
      const content = buf.subarray(pos, pos + size);
      pos += size + 1;
      const dest = path.resolve(dir, file);
      const rel = path.relative(dir, dest);
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error(`非法相对路径：${file}`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content);
      files.push(file);
    }
    return { dir, files, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

const hasPathSep = cmd => cmd.includes('/') || cmd.includes('\\');

function probeExistingPath(p) {
  if (fs.existsSync(p)) return p;
  if (process.platform === 'win32') {
    const found = which(p);
    if (found) return path.resolve(found);
  }
  return null;
}

function resolveExplicitPath(cmd, root = REPO) {
  if (path.isAbsolute(cmd)) return probeExistingPath(cmd);
  return probeExistingPath(path.resolve(cmd)) ?? probeExistingPath(path.resolve(root, cmd));
}

/** 同步探测宿主可用 Python（按仓库统一查找顺序，并跑 -c pass 避开空壳占位程序；一律返回绝对路径，防 cwd 切到快照目录后 ENOENT）。 */
export function findPython(root = REPO) {
  for (const c of pyCandidates({ root })) {
    const found = hasPathSep(c.cmd) ? resolveExplicitPath(c.cmd, root) : which(c.cmd);
    const resolved = found ? path.resolve(found) : null;
    if (resolved) {
      const probe = spawnSync(resolved, [...c.args, '-c', 'pass'], { timeout: 5000, stdio: 'ignore', windowsHide: true });
      if (!probe.error && probe.status === 0) return { bin: resolved, prefixArgs: c.args };
    }
    if (c.explicit) return null;
  }
  return null;
}

function normalizePython(pythonBin, root) {
  if (pythonBin === undefined) return findPython(root);
  if (!pythonBin) return null;
  const resolveBin = b => (!hasPathSep(b) || path.isAbsolute(b) ? b : (resolveExplicitPath(b, root) ?? path.resolve(b)));
  if (typeof pythonBin === 'string') return { bin: resolveBin(pythonBin), prefixArgs: [] };
  if (typeof pythonBin === 'object' && typeof pythonBin.bin === 'string' && pythonBin.bin) {
    return { bin: resolveBin(pythonBin.bin), prefixArgs: Array.isArray(pythonBin.prefixArgs) ? pythonBin.prefixArgs : [] };
  }
  return null;
}

/** 构造待物化 git 快照：staged 与 pushed 重叠时分两层（:file 与 HEAD:file）防暂存掩盖已提交错误。 */
function buildSnapshots(stagedList, pushedList, fallbackList) {
  const stagedSet = new Set(stagedList);
  if (pushedList.some(f => stagedSet.has(f))) {
    return [stagedList.map(file => ({ file, spec: `:${file}` })), pushedList.map(file => ({ file, spec: `HEAD:${file}` }))];
  }
  if (stagedList.length || pushedList.length) {
    return [[...stagedList.map(file => ({ file, spec: `:${file}` })), ...pushedList.map(file => ({ file, spec: `HEAD:${file}` }))]];
  }
  return [fallbackList.map(file => ({ file, spec: `HEAD:${file}` }))];
}

function headTreeFiles(root, paths) {
  const hasHead = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, timeout: GIT_TIMEOUT_MS, windowsHide: true });
  if (hasHead.error) throw new Error(`校验 HEAD 失败：${hasHead.error.message}`);
  if (hasHead.status !== 0) {
    if (hasHead.status === 1) return [];
    throw new Error(`校验 HEAD 失败（退出码 ${hasHead.status}）：${(hasHead.stderr?.toString() ?? '').trim()}`);
  }
  const r = gitFiles(['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...paths], { cwd: root });
  if (!r.ok) throw new Error(`读不到 HEAD 文件清单：${r.error}`);
  return r.files;
}
const headChangelogFiles = root => headTreeFiles(root, ['CHANGELOG.md', 'changelog.d']);

function inspectTrackedChangelog(root) {
  const idx = gitFiles(['ls-files', '-z', '--cached', '--', 'CHANGELOG.md', 'changelog.d'], { cwd: root });
  if (!idx.ok) return { ok: false, has: false, error: `读不到暂存区变更日志清单：${idx.error}` };
  if (idx.files.length) return { ok: true, has: true, error: null };
  try {
    const hf = headChangelogFiles(root);
    return { ok: true, has: hf.length > 0, error: null };
  } catch (e) {
    return { ok: false, has: false, error: e.message };
  }
}

/** 变更日志快照物化：只读 git index（及与 index 有差异时的 HEAD），不受工作区未暂存/未跟踪垃圾影响。 */
function changelogPrepares(root, base) {
  const isGit = fs.existsSync(path.join(root, '.git'));
  const snapRun = specs => {
    const snap = materializeGitFiles(root, specs);
    return { args: [CHANGELOG, 'check', '--file', path.join(snap.dir, 'CHANGELOG.md')], cleanup: snap.cleanup };
  };
  const prepIndex = () => {
    if (!isGit) return { args: [CHANGELOG, 'check', '--file', path.join(root, 'CHANGELOG.md')] };
    const idx = gitFiles(['ls-files', '-z', '--cached', '--', 'CHANGELOG.md', 'changelog.d'], { cwd: root });
    if (!idx.ok) throw new Error(`读不到暂存区变更日志清单：${idx.error}`);
    if (!idx.files.length) {
      if (!headChangelogFiles(root).length) return { skip: true, reason: '暂存区与 HEAD 均未跟踪变更日志，跳过工作区未跟踪文件' };
      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pre-push-lint-'));
      return { args: [CHANGELOG, 'check', '--file', path.join(emptyDir, 'CHANGELOG.md')], cleanup: () => fs.rmSync(emptyDir, { recursive: true, force: true }) };
    }
    return snapRun(idx.files.map(file => ({ file, spec: `:${file}` })));
  };
  const prepares = [prepIndex];
  if (isGit && base) {
    prepares.push(() => {
      const diff = spawnSync('git', ['diff', '--cached', '--quiet', '--', 'CHANGELOG.md', 'changelog.d'], { cwd: root, timeout: GIT_TIMEOUT_MS, windowsHide: true });
      if (!diff.error && diff.status === 0) return { skip: true };
      if (diff.error || diff.status !== 1) throw new Error(`比较暂存区与 HEAD 变更日志失败：${(diff.stderr?.toString() ?? diff.error?.message ?? '').trim()}`);
      const hf = headChangelogFiles(root);
      return hf.length ? snapRun(hf.map(file => ({ file, spec: `HEAD:${file}` }))) : { skip: true };
    });
  }
  return prepares;
}

// ───────────────────────── env.vars Git 快照校验 ─────────────────────────

function gitWithDeadline(args, deadline, { cwd = REPO, input = null } = {}) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.resolve({ ok: false, code: null, timedOut: true, stdout: Buffer.alloc(0), stderr: '', error: '超过剩余预算，已终止' });
  return new Promise(resolve => {
    const child = spawn('git', args, {
      cwd,
      env: childEnv(),
      stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    live.add(child);
    const outChunks = [], errChunks = [];
    let settled = false, terminating = false;
    const { exitedPromise, closedPromise } = trackChildLifecycle(child);
    const finish = r => { clearTimeout(timer); live.delete(child); if (!settled) { settled = true; resolve(r); } };
    const timer = setTimeout(() => {
      if (settled || terminating) return;
      terminating = true;
      killTree(child);
      child.stdin?.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      void reapChildTree(child, exitedPromise, closedPromise).finally(() => finish({ ok: false, code: null, timedOut: true, stdout: Buffer.concat(outChunks), stderr: Buffer.concat(errChunks).toString('utf8'), error: '超过剩余预算，已终止' }));
    }, Math.max(0, deadline - Date.now()));
    child.stdout.on('data', d => outChunks.push(d));
    child.stderr.on('data', d => errChunks.push(d));
    child.on('error', e => {
      if (terminating) return;
      finish({
        ok: false, code: null, timedOut: false,
        stdout: Buffer.concat(outChunks), stderr: Buffer.concat(errChunks).toString('utf8'),
        error: e.code === 'ENOENT' ? '找不到 git 命令' : `git ${args[0]} 没跑完：${e.message}`,
      });
    });
    child.on('close', code => {
      if (terminating) return;
      const stdout = Buffer.concat(outChunks);
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code === 0) finish({ ok: true, code: 0, timedOut: false, stdout, stderr, error: null });
      else finish({ ok: false, code, timedOut: false, stdout, stderr, error: `git ${args.join(' ')} 退出码 ${code}：${stderr.trim().split('\n').pop() ?? ''}` });
    });
    if (input !== null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

async function readGitBlobsBatch(root, prefix, files, deadline) {
  const blobs = new Map();
  if (!files.length) return { ok: true, blobs, timedOut: false, error: null };
  for (const file of files) {
    if (file.includes('\n') || file.includes('\r')) {
      return { ok: false, blobs, timedOut: false, error: `待检路径含换行符，无法从 Git 快照安全读取：${JSON.stringify(file)}` };
    }
  }
  const specPrefix = prefix ? `${prefix}:` : ':0:';
  const specs = files.map(file => ({ file, spec: `${specPrefix}${file}` }));
  const input = `${specs.map(s => s.spec).join('\n')}\n`;
  const r = await gitWithDeadline(['cat-file', '--batch'], deadline, { cwd: root, input });
  if (!r.ok) return { ok: false, blobs, timedOut: r.timedOut, error: r.error };
  const buf = r.stdout;
  let pos = 0;
  for (const { file, spec } of specs) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) return { ok: false, blobs, timedOut: false, error: `git cat-file 输出截断，读不到 ${spec}` };
    const header = buf.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
      return { ok: false, blobs, timedOut: false, error: `快照中找不到待检文件：${spec}` };
    }
    const parts = header.split(' ');
    const size = Number(parts[2]);
    if (parts[1] !== 'blob' || !Number.isInteger(size) || size < 0 || pos + size + 1 > buf.length) {
      return { ok: false, blobs, timedOut: false, error: `快照对象异常（${spec}）：${header}` };
    }
    blobs.set(file, buf.subarray(pos, pos + size).toString('utf8'));
    pos += size + 1;
  }
  return { ok: true, blobs, timedOut: false, error: null };
}

async function evalEnvVarsSnapshot(root, { label, prefix, tracked, deadline, reuseBlobs = null, dirtySet = null }) {
  const trackedSet = new Set(tracked);
  if (!trackedSet.has(ENV_SPEC)) {
    const msg = `Git ${label} 快照缺少 ${ENV_SPEC}`;
    return { ok: false, code: 4, summary: msg, detail: msg };
  }
  if (!trackedSet.has(ENV_DOC)) {
    const msg = `Git ${label} 快照缺少 ${ENV_DOC}`;
    return { ok: false, code: 4, summary: msg, detail: msg };
  }
  const codeFiles = tracked.filter(p => ENV_SCAN_RE.test(p) && ENV_CODE_EXT_RE.test(p) && !ENV_TEST_FILE_RE.test(p) && !p.startsWith('tools/repo-check/rules/env/'));
  const initialFiles = [...new Set([ENV_SPEC, ENV_DOC, ...codeFiles])];
  const blobs = new Map();
  const toFetch = [];
  for (const f of initialFiles) {
    if (reuseBlobs && (!dirtySet || !dirtySet.has(f)) && reuseBlobs.has(f)) blobs.set(f, reuseBlobs.get(f));
    else toFetch.push(f);
  }
  if (toFetch.length) {
    const firstBatch = await readGitBlobsBatch(root, prefix, toFetch, deadline);
    if (!firstBatch.ok) {
      return { ok: false, code: firstBatch.timedOut ? null : 4, summary: `读取 Git ${label} 快照失败：${firstBatch.error}`, detail: firstBatch.error };
    }
    for (const [k, v] of firstBatch.blobs) blobs.set(k, v);
  }
  const specText = blobs.get(ENV_SPEC);
  let parsedSpec;
  try {
    parsedSpec = JSON.parse(specText);
  } catch (e) {
    const msg = `Git ${label} 快照的 ${ENV_SPEC} 不是合法 JSON：${e.message}`;
    return { ok: false, code: 4, summary: msg, detail: msg };
  }
  if (!parsedSpec || typeof parsedSpec !== 'object' || !Array.isArray(parsedSpec.envVars) || (parsedSpec.systemVars !== undefined && !Array.isArray(parsedSpec.systemVars))) {
    const msg = `Git ${label} 快照的 ${ENV_SPEC} 缺少合法 envVars 或 systemVars 数组`;
    return { ok: false, code: 4, summary: msg, detail: msg };
  }
  const extraReadBy = [...new Set(parsedSpec.envVars.flatMap(v => (Array.isArray(v?.readBy) ? v.readBy : [])))]
    .filter(rb => typeof rb === 'string' && trackedSet.has(rb) && !blobs.has(rb));
  if (extraReadBy.length) {
    const extraFetch = [];
    for (const rb of extraReadBy) {
      if (reuseBlobs && (!dirtySet || !dirtySet.has(rb)) && reuseBlobs.has(rb)) blobs.set(rb, reuseBlobs.get(rb));
      else extraFetch.push(rb);
    }
    if (extraFetch.length) {
      const extraBatch = await readGitBlobsBatch(root, prefix, extraFetch, deadline);
      if (!extraBatch.ok) {
        return { ok: false, code: extraBatch.timedOut ? null : 4, summary: `读取 Git ${label} 快照 readBy 失败：${extraBatch.error}`, detail: extraBatch.error };
      }
      for (const [k, v] of extraBatch.blobs) blobs.set(k, v);
    }
  }
  if (Date.now() > deadline) {
    return { ok: false, code: null, summary: '超过剩余预算，已终止', detail: '超过剩余预算，已终止' };
  }
  const scanTracked = reuseBlobs && dirtySet && !dirtySet.has(ENV_SPEC) && !dirtySet.has(ENV_DOC)
    ? tracked.filter(p => dirtySet.has(p))
    : tracked;
  const snapCtx = {
    root,
    staged: !prefix,
    tracked: () => scanTracked,
    exists: rel => trackedSet.has(rel),
    read: rel => (blobs.has(rel) ? blobs.get(rel) : null),
  };
  const results = await runEnvRules(snapCtx, { only: ['env.vars'] });
  if (!results.length) {
    const msg = `env.vars 规则未执行（Git ${label} 快照）`;
    return { ok: false, code: 4, summary: msg, detail: msg };
  }
  const errors = results.flatMap(r => r.findings.filter(f => f.level === 'error'));
  const warns = results.flatMap(r => r.findings.filter(f => f.level === 'warn'));
  if (errors.length) {
    const lines = errors.slice(0, 12).map(e => `[${label}] ${e.file ? `${e.file}: ` : ''}${e.message}${e.fix ? `\n  修复：${e.fix}` : ''}`);
    if (errors.length > 12) lines.push(`……另有 ${errors.length - 12} 条`);
    return {
      ok: false,
      code: 4,
      summary: `Git ${label} 快照发现 ${errors.length} 个 env.vars 错误：${errors[0].message}`,
      detail: lines.join('\n'),
    };
  }
  return { ok: true, code: 0, warns: warns.length, blobs };
}

/** 对 Git index（以及暂存区与 HEAD 存在代码/环境配置差异或同时有 staged/pushed 时的 HEAD）快照跑 env.vars，严禁回退读工作区磁盘。 */
async function runEnvVarsSnapshotCheck(root, { base = null, staged = [], pushed = [], deleted = [], deadline }) {
  const idxRes = await gitWithDeadline(['-c', 'core.quotepath=off', 'ls-files', '-z', '--cached'], deadline, { cwd: root });
  if (!idxRes.ok) {
    return { ok: false, code: idxRes.timedOut ? null : 4, summary: `读不到暂存区文件清单：${idxRes.error}`, detail: idxRes.error };
  }
  const indexTracked = [...new Set(idxRes.stdout.toString('utf8').split('\0').filter(Boolean))];
  const indexSet = new Set(indexTracked);

  let headTracked = null;
  let dirtySet = null;
  let needHead = false;
  if (base) {
    const hasHead = await gitWithDeadline(['rev-parse', '--verify', '--quiet', 'HEAD'], deadline, { cwd: root });
    if (hasHead.timedOut) return { ok: false, code: null, summary: '超过剩余预算，已终止', detail: hasHead.error };
    if (hasHead.ok) {
      const diffRes = await gitWithDeadline(['diff', '--cached', '--name-only', '--no-renames', '-z'], deadline, { cwd: root });
      if (!diffRes.ok) {
        return { ok: false, code: diffRes.timedOut ? null : 4, summary: `比较暂存区与 HEAD 失败：${diffRes.error}`, detail: diffRes.error };
      }
      const indexDiffFiles = diffRes.stdout.toString('utf8').split('\0').filter(Boolean);
      dirtySet = new Set(indexDiffFiles);
      needHead = indexDiffFiles.some(f => ENV_VARS_TRIGGER_RE.test(f)) || (staged.length > 0 && pushed.length > 0);
      if (needHead) {
        const headRes = await gitWithDeadline(['-c', 'core.quotepath=off', 'ls-tree', '-r', '-z', '--name-only', 'HEAD'], deadline, { cwd: root });
        if (!headRes.ok) {
          return { ok: false, code: headRes.timedOut ? null : 4, summary: `读不到 HEAD 文件清单：${headRes.error}`, detail: headRes.error };
        }
        headTracked = [...new Set(headRes.stdout.toString('utf8').split('\0').filter(Boolean))];
      }
    }
  }

  const headSet = headTracked ? new Set(headTracked) : null;
  const touchedSet = new Set([...staged, ...pushed, ...deleted]);
  const hasRegistry = ENV_REGISTRY_FILES.some(f =>
    indexSet.has(f)
    || (headSet && headSet.has(f))
    || touchedSet.has(f)
    || fs.existsSync(path.join(root, f))
  );
  if (!hasRegistry) {
    return { ok: true, code: 0, summary: '当前目录缺少 tools/repo-check.mjs 或环境登记表，跳过环境变量登记检查' };
  }

  const checked = [];
  const idxEval = await evalEnvVarsSnapshot(root, { label: 'index', prefix: '', tracked: indexTracked, deadline });
  if (!idxEval.ok) return idxEval;
  checked.push('index');

  let totalWarns = idxEval.warns;
  if (needHead && headTracked) {
    const headEval = await evalEnvVarsSnapshot(root, { label: 'HEAD', prefix: 'HEAD', tracked: headTracked, deadline, reuseBlobs: idxEval.blobs, dirtySet });
    if (!headEval.ok) return headEval;
    checked.push('HEAD');
    totalWarns += headEval.warns;
  }

  return {
    ok: true,
    code: 0,
    summary: `OK env.vars（Git 快照：${checked.join(' + ')}，0 error${totalWarns ? `，${totalWarns} warn` : ''}）`,
  };
}

/** 按待检路径复用 tests/ci/ci-filter.mjs 计算 --with-affected 受影响的纯 Node 轻量测试域。 */
export function resolveAffectedDomains(files) {
  if (!Array.isArray(files) || !files.length) return { domains: [], reason: '没有待检文件，跳过受影响域快测' };
  const c = classifyCiPaths(files);
  if (c.docs_or_site_only) return { domains: [], reason: '纯文档或作品站变更，没有受影响的测试域' };
  const route = c.route ?? (c.blocking.length ? routeChanges(c.blocking) : null);
  if (!route) return { domains: [], reason: '改动触及不可分流的共享入口，跳过本地受影响域快测（由 CI 全量覆盖）' };
  const domains = route.domains.filter(d => LIGHT_NODE_SET.has(d));
  if (!domains.length) return { domains: [], reason: `受影响域（${route.domains.join(', ') || '无'}）需重型环境或已由默认快档覆盖，跳过本地受影响域快测` };
  return { domains, reason: null };
}

/**
 * 检出 core-render crate 目录下 Git 树 mode 为 120000 的符号链接（暂存区与 HEAD 各查一遍）。
 * 快照物化（git cat-file --batch）会把符号链接 blob 写成普通文件，链接目标一旦指向 crate 外，
 * checkPathDeps 的 realpath 判定就退化成纯词法放行，所以这里必须 Fail-Closed 拒收，而不是只靠词法校验。
 */
export function coreSplitSymlinks(root, dir = CORE_SPLIT_DIR, { spawnGit = spawnSync } = {}) {
  const parse = (entries) => entries.flatMap((entry) => {
    const tab = entry.indexOf('\t');
    if (tab < 0) return [];
    const mode = entry.slice(0, tab).split(' ')[0];
    return mode === '120000' ? [entry.slice(tab + 1)] : [];
  });
  const cached = gitFiles(['ls-files', '-s', '-z', '--cached', '--', dir], { cwd: root, spawnGit });
  if (!cached.ok) return { ok: false, links: [], error: `读不到暂存区 ${dir} 的模式清单：${cached.error}` };
  const links = parse(cached.files);
  const hasHead = spawnGit('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, timeout: GIT_TIMEOUT_MS, windowsHide: true });
  if (hasHead.error) return { ok: false, links, error: `校验 HEAD 失败：${hasHead.error.message}` };
  if (hasHead.signal) {
    const detail = (hasHead.stderr?.toString() ?? '').trim();
    return { ok: false, links, error: `校验 HEAD 失败（信号 ${hasHead.signal}）${detail ? `：${detail}` : ''}` };
  }
  if (hasHead.status !== 0) {
    if (hasHead.status === 1) return { ok: true, links, error: null };
    const detail = (hasHead.stderr?.toString() ?? '').trim();
    return { ok: false, links, error: `校验 HEAD 失败（退出码 ${hasHead.status}）${detail ? `：${detail}` : ''}` };
  }
  const head = gitFiles(['ls-tree', '-r', '-z', 'HEAD', '--', dir], { cwd: root, spawnGit });
  if (!head.ok) return { ok: false, links, error: `读不到 HEAD ${dir} 的模式清单：${head.error}` };
  for (const link of parse(head.files)) if (!links.includes(link)) links.push(link);
  return { ok: true, links, error: null };
}

/** core-render 拆仓边界门禁（Fail-Closed）：Git 仓库从 index / HEAD 快照物化 Cargo.toml 与 src/** 到临时目录运行 --root <snapDir>（finally 清理），仅非 Git 目录回退读磁盘。 */
export function coreRenderSplitJob(root = REPO, base = null) {
  const label = 'core-render 拆仓边界', script = path.join(REPO, CORE_SPLIT);
  if (!fs.existsSync(script)) return { label, skipped: `当前仓库没有 ${CORE_SPLIT}，跳过 core-render 拆仓边界检查` };
  if (!fs.existsSync(path.join(root, '.git'))) {
    if (!fs.existsSync(path.join(root, CORE_SPLIT)) && !fs.existsSync(path.join(root, CORE_SPLIT_CARGO))) return { label, skipped: `当前目录没有 ${CORE_SPLIT} 与 ${CORE_SPLIT_CARGO}，跳过 core-render 拆仓边界检查` };
    return { label, args: [script, '--root', root] };
  }
  const symlinks = coreSplitSymlinks(root);
  if (!symlinks.ok) return { label, fail: symlinks.error };
  if (symlinks.links.length) {
    return { label, fail: `${CORE_SPLIT_DIR} 下不允许 Git 符号链接（tree mode 120000），快照物化会把它退化成普通文件而漏掉仓外逃逸：${symlinks.links.join(', ')}` };
  }
  const idx = gitFiles(['ls-files', '-z', '--cached', '--', ...CORE_SPLIT_TRACKED], { cwd: root });
  if (!idx.ok) return { label, fail: `读不到暂存区 core-render 清单：${idx.error}` };
  if (!idx.files.length) {
    try { if (!headTreeFiles(root, CORE_SPLIT_TRACKED).length) return { label, skipped: '暂存区与 HEAD 均未跟踪 core-render crate 或门禁脚本，跳过 core-render 拆仓边界检查' }; }
    catch (e) { return { label, fail: e.message }; }
  }
  const snapRun = specs => {
    if (!specs.length) {
      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pre-push-lint-'));
      return { args: [script, '--root', emptyDir], cleanup: () => fs.rmSync(emptyDir, { recursive: true, force: true }) };
    }
    const snap = materializeGitFiles(root, specs);
    return { args: [script, '--root', snap.dir], cleanup: snap.cleanup };
  };
  const prepares = [() => {
    const cur = gitFiles(['ls-files', '-z', '--cached', '--', CORE_SPLIT_CARGO, CORE_SPLIT_SRC], { cwd: root });
    if (!cur.ok) throw new Error(`读不到暂存区 core-render 清单：${cur.error}`);
    return snapRun(cur.files.map(file => ({ file, spec: `:${file}` })));
  }];
  if (base) {
    prepares.push(() => {
      const diff = spawnSync('git', ['diff', '--cached', '--quiet', '--', CORE_SPLIT_CARGO, CORE_SPLIT_SRC], { cwd: root, timeout: GIT_TIMEOUT_MS, windowsHide: true });
      if (!diff.error && diff.status === 0) return { skip: true };
      if (diff.error || diff.status !== 1) throw new Error(`比较暂存区与 HEAD core-render 失败：${(diff.stderr?.toString() ?? diff.error?.message ?? '').trim()}`);
      const hf = headTreeFiles(root, [CORE_SPLIT_CARGO, CORE_SPLIT_SRC]);
      return !hf.length && !headTreeFiles(root, [CORE_SPLIT]).length ? { skip: true } : snapRun(hf.map(file => ({ file, spec: `HEAD:${file}` })));
    });
  }
  return { label, args: [script, '--root', root], prepare: prepares[0], prepares };
}

/** 把待检文件分派成要跑的检查（纯函数，便于单测）。每项是 { label, args }（起子进程）、{ label, run }（进程内异步快照检查）、{ label, skipped }（没有可查的，照实说）或 { label, fail }（Fail-Closed）。 */
export function planChecks({ staged, pushed, deleted = [], stagedBlobs = null, pushedBlobs = null, base, mjs, py, eslintOk, pythonBin, withAffected = false, error = null, root = REPO }) {
  const jobs = [{ label: '架构守卫', args: ['beiming/kernel/guard.mjs'] },
    { label: '文件级环检', args: ['tools/check-file-cycles.mjs'] },
    { label: 'CI 分流单测', args: ['--test', 'tests/ci/ci-plan.test.mjs', 'tests/ci/shards.test.mjs'], gate: ciPassed },
    // 四家插件清单与技能的版本锚点、清单里的 MCP 连接只有 beiming mcp connect；版本漂移用 --write 同步
    { label: '版本与插件清单', args: ['tools/sync-agent-versions.mjs', '--check'] },
    // 发行包的 files 等于「随处可用」命令的引用闭包；入口链路多 import 了文件就漂移，用 node tools/pack-files.mjs 更新。
    // 路径拆开写：这一项只沿那几条命令的引用闭包走；整段写出来，CI 分流的引用图会顺着它把整张子命令表（声音、路线等）都算成推送前测试的依赖
    { label: '发行包清单', args: [['tools', 'pack-files.mjs'].join('/'), '--check'] }];
  if (error) jobs.push({ label: '待检文件', fail: error });
  const isGit = fs.existsSync(path.join(root, '.git'));
  // 变更日志检查：Git 仓库按 index / HEAD 快照判定是否存在被跟踪变更日志（不读工作区），非 Git 目录才看工作区
  if (!fs.existsSync(path.join(REPO, CHANGELOG))) {
    jobs.push({ label: '变更日志检查', skipped: `当前仓库没有 ${CHANGELOG}，跳过变更日志检查` });
  } else if (isGit) {
    const trackedLog = inspectTrackedChangelog(root);
    if (!trackedLog.ok) {
      jobs.push({ label: '变更日志检查', fail: trackedLog.error });
    } else if (trackedLog.has) {
      const prepares = changelogPrepares(root, base);
      jobs.push({ label: '变更日志检查', args: [CHANGELOG, 'check', '--file', path.join(root, 'CHANGELOG.md')], prepare: prepares[0], prepares });
    } else {
      jobs.push({ label: '变更日志检查', skipped: '暂存区与 HEAD 均未跟踪变更日志，跳过变更日志检查' });
    }
  } else if (fs.existsSync(path.join(root, 'CHANGELOG.md')) || fs.existsSync(path.join(root, 'changelog.d'))) {
    const prepares = changelogPrepares(root, base);
    jobs.push({ label: '变更日志检查', args: [CHANGELOG, 'check', '--file', path.join(root, 'CHANGELOG.md')], prepare: prepares[0], prepares });
  } else {
    jobs.push({ label: '变更日志检查', skipped: '当前目录没有 CHANGELOG.md 或 changelog.d/，跳过变更日志检查' });
  }
  // 合规扫描：暂存区与待推送提交各扫一遍；待推送提交剔除与暂存区完全相同 (file, blobSha) 的冗余条目，同时保留全部中间提交快照
  if (staged.length) jobs.push({ label: `合规扫描（暂存区 ${staged.length} 个文件）`, args: ['tools/compliance/scan.mjs', '--staged', '--root', root] });
  const pushLayers = Array.isArray(pushedBlobs) ? partitionBlobs(pushedBlobs, staged.length ? stagedBlobs : null) : (pushed.length ? [null] : []);
  if (pushLayers.length) {
    const pushFlat = Array.isArray(pushedBlobs) ? pushLayers.flat() : [];
    const pushFilesCount = Array.isArray(pushedBlobs) ? new Set(pushFlat.map(e => e.file)).size : pushed.length;
    const label = pushLayers.length > 1
      ? `合规扫描（待推送提交 ${pushFilesCount} 个文件 / ${pushFlat.length} 个快照）`
      : `合规扫描（待推送提交 ${pushFilesCount} 个文件）`;
    const prepares = pushLayers.map(layer => (shared = null) => {
      const range = pushRangeGitdir(base, root, layer, shared);
      return { env: range.env, cleanup: () => rmDirSafe(range.dir) };
    });
    const job = { label, args: ['tools/compliance/scan.mjs', '--staged', '--root', root], prepare: prepares[0], prepares };
    if (pushLayers.length > 1) {
      job.prepareShared = () => preparePushRangeShared(base, root);
      job.parallelPrepares = 4;
    }
    jobs.push(job);
  }
  if (!staged.length && !pushLayers.length) jobs.push({ label: '合规扫描', skipped: '暂存区与待推送提交都没有文件，没有要扫的内容' });
  // eslint：物化暂存区 / HEAD 快照到临时目录再跑（不直接读工作区，防未提交本地修复掩盖已提交/已暂存错误）；缺 eslint 判失败
  const stagedMjs = staged.filter(f => f.endsWith('.mjs'));
  const pushedMjs = pushed.filter(f => f.endsWith('.mjs'));
  const targetMjs = mjs ?? [...new Set([...stagedMjs, ...pushedMjs])];
  if (!targetMjs.length) jobs.push({ label: 'ESLint（待检 .mjs）', skipped: '暂存区与待推送提交都没有 .mjs，不需要检查' });
  else if (!eslintOk) jobs.push({ label: `ESLint（待检 .mjs ${targetMjs.length} 个）`, fail: `有 ${targetMjs.length} 个待检 .mjs 但找不到 ${ESLINT}：先 npm install，再重跑` });
  else {
    const eslintPrefix = [path.join(REPO, ESLINT), '--no-config-lookup', '--config', path.join(REPO, 'eslint.config.js')];
    const prepares = buildSnapshots(stagedMjs, pushedMjs, targetMjs).map(specs => () => {
      const snap = materializeGitFiles(root, specs);
      return { root: snap.dir, args: [...eslintPrefix, ...snap.files], cleanup: snap.cleanup };
    });
    jobs.push({ label: `ESLint（待检 .mjs ${targetMjs.length} 个）`, args: [...eslintPrefix, ...targetMjs], prepare: prepares[0], prepares });
  }
  // Python 快照语法检查（py_compile）：物化暂存区 / HEAD 快照到临时目录编译，绝不向真实工作区写 __pycache__
  const stagedPy = staged.filter(f => f.endsWith('.py'));
  const pushedPy = pushed.filter(f => f.endsWith('.py'));
  const targetPy = py ?? [...new Set([...stagedPy, ...pushedPy])];
  if (!targetPy.length) jobs.push({ label: 'Python 语法检查（py_compile）', skipped: '暂存区与待推送提交都没有 .py，不需要检查' });
  else {
    const pySpec = normalizePython(pythonBin, root);
    if (!pySpec) jobs.push({ label: `Python 语法检查（待检 .py ${targetPy.length} 个）`, fail: `有 ${targetPy.length} 个待检 .py 但找不到可用 Python 解释器：运行 beiming setup 或设置 BEIMING_PYTHON 后重跑` });
    else {
      const pyPrefix = [...pySpec.prefixArgs, '-m', 'py_compile'];
      const prepares = buildSnapshots(stagedPy, pushedPy, targetPy).map(specs => () => {
        const snap = materializeGitFiles(root, specs);
        const filesArg = snap.files.map(f => (f.startsWith('-') ? `./${f}` : f));
        return { bin: pySpec.bin, root: snap.dir, args: [...pyPrefix, ...filesArg], env: { ...childEnv(), PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }, cleanup: snap.cleanup };
      });
      jobs.push({ label: `Python 语法检查（待检 .py ${targetPy.length} 个）`, bin: pySpec.bin, args: [...pyPrefix, ...targetPy], prepare: prepares[0], prepares });
    }
  }
  // 环境变量登记检查（env.vars）：Git 仓库检查 index / HEAD 快照（不读工作区），非 Git 目录回退 repo-check；触发判定含已删除路径
  const allTouched = [...new Set([...staged, ...pushed, ...deleted])];
  const hasEnvDisk = fs.existsSync(path.join(root, REPO_CHECK)) && fs.existsSync(path.join(root, ENV_SPEC)) && fs.existsSync(path.join(root, ENV_DOC));
  if (!isGit && !hasEnvDisk) jobs.push({ label: '环境变量登记检查（env.vars）', skipped: '当前目录缺少 tools/repo-check.mjs 或环境登记表，跳过环境变量登记检查' });
  else if (!allTouched.some(f => ENV_VARS_TRIGGER_RE.test(f))) jobs.push({ label: '环境变量登记检查（env.vars）', skipped: '待检文件无代码或环境配置变更，不需要检查环境变量登记' });
  else if (isGit) {
    jobs.push({
      label: '环境变量登记检查（env.vars）',
      args: [REPO_CHECK, '--only', 'env.vars', '--root', root],
      run: deadline => runEnvVarsSnapshotCheck(root, { base, staged, pushed, deleted, deadline }),
    });
  } else {
    jobs.push({ label: '环境变量登记检查（env.vars）', args: [REPO_CHECK, '--only', 'env.vars', '--root', root] });
  }
  jobs.push(coreRenderSplitJob(root, base));
  // --with-affected 变更域快测档：复用 ci-filter 仅跑无浏览器/无 FFmpeg 的纯 Node 受影响单测域（含已删除路径）
  if (withAffected) {
    const affected = resolveAffectedDomains(allTouched);
    if (!affected.domains.length) jobs.push({ label: '受影响域快测（--with-affected）', skipped: affected.reason });
    else jobs.push({ label: `受影响域快测（${affected.domains.join(', ')}）`, args: [RUN_TESTS, '--only', affected.domains.join(','), '--kind', 'node', '--root', root], gate: affectedPassed });
  }
  return jobs;
}

// ───────────────────────── 子进程：超时与进程树 ─────────────────────────

const live = new Set();
/** 子进程的环境：去掉 NODE_TEST_CONTEXT。硬包本身被测试嵌套调用时（端到端回归），这个变量会让里面再起的 node --test
 *  以为自己在测试文件里递归调用 run()，一个文件都不跑、还退出 0。 */
export const childEnv = () => { const e = { ...process.env }; delete e.NODE_TEST_CONTEXT; return e; };
const REAP_TIMEOUT_MS = 1500;
const REAP_POLL_MS = 10;

function trackChildLifecycle(child) {
  const exitedPromise = new Promise(res => {
    child.once('exit', res);
    child.once('error', res);
  });
  const closedPromise = new Promise(res => {
    child.once('close', res);
    child.once('error', res);
  });
  return { exitedPromise, closedPromise };
}

// 强杀后有界等待主子进程退出/close（Windows 释放 CWD 与文件句柄）及 POSIX 进程组清空，防止调用方在进程收尸前删临时目录撞 EPERM。
export async function reapChildTree(child, exitedPromise, closedPromise, { timeoutMs = REAP_TIMEOUT_MS } = {}) {
  const pid = child?.pid;
  const deadline = performance.now() + timeoutMs;
  const remaining = () => Math.max(0, deadline - performance.now());
  if (remaining() > 0) {
    let capTimer;
    await Promise.race([
      Promise.all([exitedPromise, closedPromise]),
      new Promise(r => { capTimer = setTimeout(r, remaining()); }),
    ]);
    clearTimeout(capTimer);
  }
  if (process.platform !== 'win32' && pid) {
    while (groupAlive(pid) && remaining() > 0) {
      await new Promise(r => setTimeout(r, Math.min(REAP_POLL_MS, remaining())));
    }
  }
}

// 结束整棵进程树（对齐 tools/run-tests.mjs 的 killTree）：
// POSIX 下子进程是进程组长（detached），向整组 -pid 发信号（即使主子进程已退、孙进程仍攥管道也能清掉整组）；
// Windows 下主子进程已退出时直接返回以防 PID 复用误杀，否则用 taskkill.exe /PID <pid> /T /F 结束整棵树。
export function killTree(child, signal = 'SIGKILL') {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const res = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
    if (res.error || (res.status !== 0 && child.exitCode === null && child.signalCode === null)) { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }
    return;
  }
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* 已退出 */ } }
}

// 跑一个子进程；到 deadline（绝对时间戳）还没结束或收到中止信号（signal）就连同它的整棵进程树一起终止，按失败（code = null）返回，不让单个检查挂死整个硬包。
export function runWithDeadline(args, deadline, { bin = process.execPath, env = childEnv(), root = REPO, signal = null } = {}) {
  if (signal?.aborted) return Promise.resolve({ code: null, out: '\n已取消\n' });
  return new Promise(resolve => {
    const child = spawn(bin, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    live.add(child);
    let out = '', settled = false, terminating = false, timer;
    const { exitedPromise, closedPromise } = trackChildLifecycle(child);
    const collect = d => { out += d; };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const finish = r => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      live.delete(child);
      if (!settled) { settled = true; resolve(r); }
    };
    const terminate = reason => {
      if (settled || terminating) return;
      terminating = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      killTree(child);
      // 先销毁管道防逃逸孙进程无限卡住 close，再有界等待子进程退出与进程组清空后再返回。
      child.stdout.destroy();
      child.stderr.destroy();
      void reapChildTree(child, exitedPromise, closedPromise).finally(() => finish({ code: null, out: `${out}\n${reason}\n` }));
    };
    const onAbort = () => terminate('已取消');
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => terminate('超过剩余预算，已终止'), Math.max(0, deadline - Date.now()));
    child.on('error', e => { if (!terminating) finish({ code: null, out: `${out}\n启动失败：${e.message}\n` }); });
    child.on('close', code => { if (!terminating) finish({ code, out }); });
  });
}

/** 主进程收到信号时，由这里登记的清理把还在跑的子进程树全部结束。 */
export const killLive = () => { for (const c of live) killTree(c); };

async function run(ctx) {
  const withAffected = Boolean(ctx.opts['with-affected']);
  const budgetMs = ctx.opts['budget-ms'] ?? (withAffected ? DEFAULT_AFFECTED_BUDGET_MS : DEFAULT_BUDGET_MS);
  const t0 = Date.now(), deadline = t0 + budgetMs;
  const off = ctx.onCleanup(killLive);
  try { return await runChecks(ctx, { budgetMs, t0, deadline, withAffected }); } finally { off(); }
}

/** 跑完全部检查并给出 { data } 或 { exitCode: 4, data, error }。root、files、eslintOk、pythonBin 与 withAffected 可由测试注入。 */
export async function runChecks(ctx, { budgetMs, t0, deadline, root = REPO, env = process.env, files = collectFiles(root, env), eslintOk = fs.existsSync(path.join(REPO, ESLINT)), pythonBin, withAffected = false, jobs = null }) {
  const mjs = files.files.filter(f => f.endsWith('.mjs'));
  const py = files.files.filter(f => f.endsWith('.py'));
  const jobList = jobs ?? planChecks({ staged: files.staged, pushed: files.pushed, deleted: files.deleted ?? [], stagedBlobs: files.stagedBlobs ?? null, pushedBlobs: files.pushedBlobs, base: files.base, mjs, py, eslintOk, pythonBin, withAffected, error: files.error, root });
  const results = await Promise.all(jobList.map(async j => {
    const start = Date.now();
    const done = r => ({ label: j.label, ms: Date.now() - start, ...r });
    if (j.fail) return done({ ok: false, code: 4, summary: j.fail });
    if (j.skipped) return done({ ok: true, code: 0, summary: j.skipped });
    if (j.run) {
      try { return done(await j.run(deadline)); }
      catch (e) { return done({ ok: false, code: null, summary: `没跑起来：${e.message}` }); }
    }
    const prepares = j.prepares ?? (j.prepare ? [j.prepare] : [null]);
    let shared = null, offSharedCleanup = null;
    try {
      if (typeof j.prepareShared === 'function') {
        if (Date.now() >= deadline) return done({ ok: false, code: null, summary: '超过剩余预算，已终止' });
        shared = await j.prepareShared();
        if (shared?.cleanup) offSharedCleanup = ctx.onCleanup(shared.cleanup);
      }
      const evalOut = (code, out) => {
        const c = testCounts(out);
        const summary = code === null ? tail(out) : (j.gate ? `pass ${c.pass ?? 0} / fail ${c.fail ?? 0} / skipped ${c.skipped ?? 0}` : tail(out)) || `退出码 ${code}`;
        return { ok: code === 0 && (!j.gate || j.gate(c, out)), code, summary, detail: out.trim().split('\n').slice(-15).join('\n') };
      };
      const concurrency = Math.min(Math.max(1, Number(j.parallelPrepares) || 1), prepares.length);
      if (concurrency > 1) {
        const controller = new AbortController();
        let nextIdx = 0;
        let firstFailure = null;
        let lastSuccess = null;
        let lastSuccessIdx = -1;
        const skipReasons = new Array(prepares.length).fill(null);
        const runWorker = async () => {
          while (!controller.signal.aborted) {
            const idx = nextIdx++;
            if (idx >= prepares.length) break;
            const prep = prepares[idx];
            let bin = j.bin, env, runRoot = j.root, runArgs = j.args, cleanup = null, offCleanup = null;
            try {
              if (Date.now() >= deadline) {
                if (!firstFailure) firstFailure = { ok: false, code: null, summary: '超过剩余预算，已终止' };
                controller.abort();
                break;
              }
              if (prep) {
                const p = await prep(shared);
                if (p) {
                  cleanup = p.cleanup ?? null;
                  if (cleanup) offCleanup = ctx.onCleanup(cleanup);
                  if (p.skip) { skipReasons[idx] = p.reason ?? null; continue; }
                  if (controller.signal.aborted) break;
                  if (p.bin) bin = p.bin;
                  env = p.env;
                  if (p.root) runRoot = p.root;
                  if (p.args) runArgs = p.args;
                }
              }
              if (controller.signal.aborted) break;
              const runOpts = {
                ...(bin ? { bin } : {}),
                ...(env ? { env } : {}),
                ...(runRoot ? { root: runRoot } : {}),
                signal: controller.signal,
              };
              const { code, out } = await runWithDeadline(runArgs, deadline, runOpts);
              if (controller.signal.aborted) break;
              const res = evalOut(code, out);
              if (!res.ok) {
                if (!firstFailure) firstFailure = res;
                controller.abort();
                break;
              }
              if (idx > lastSuccessIdx) { lastSuccessIdx = idx; lastSuccess = res; }
            } catch (e) {
              if (!firstFailure) firstFailure = { ok: false, code: null, summary: `没跑起来：${e.message}` };
              controller.abort();
              break;
            } finally {
              offCleanup?.();
              try {
                await cleanup?.();
              } catch (cleanupErr) {
                ctx.warn?.('pre-push.cleanup', `并发检查临时目录清理失败（${j.label}）：${cleanupErr?.message ?? cleanupErr}`);
              }
            }
          }
        };
        await Promise.all(Array.from({ length: concurrency }, runWorker));
        if (firstFailure) return done(firstFailure);
        return done(lastSuccess ?? { ok: true, code: 0, summary: skipReasons.find(Boolean) ?? '无需检查，已跳过' });
      }
      let last = null, skipReason = null;
      for (const prep of prepares) {
        let bin = j.bin, env, runRoot = j.root, runArgs = j.args, cleanup = null, offCleanup = null;
        try {
          if (prep) {
            const p = await prep(shared);
            if (p) {
              cleanup = p.cleanup ?? null;
              if (cleanup) offCleanup = ctx.onCleanup(cleanup);
              if (p.skip) { skipReason ??= p.reason ?? null; continue; }
              if (p.bin) bin = p.bin;
              env = p.env;
              if (p.root) runRoot = p.root;
              if (p.args) runArgs = p.args;
            }
          }
          const runOpts = bin || env || runRoot ? { ...(bin ? { bin } : {}), ...(env ? { env } : {}), ...(runRoot ? { root: runRoot } : {}) } : undefined;
          const { code, out } = await runWithDeadline(runArgs, deadline, runOpts);
          last = evalOut(code, out);
          if (!last.ok) return done(last);
        } finally {
          offCleanup?.();
          await cleanup?.();
        }
      }
      return done(last ?? { ok: true, code: 0, summary: skipReason ?? '无需检查，已跳过' });
    } catch (e) {
      return done({ ok: false, code: null, summary: `没跑起来：${e.message}` });
    } finally {
      offSharedCleanup?.();
      await shared?.cleanup?.();
    }
  }));
  const policy = validateTrackPolicy(root);
  results.push({ label: '轨道策略', ms: 0, ok: policy.ok, code: policy.ok ? 0 : 4, summary: policy.ok ? `${POLICY} 合法，${FORBIDDEN} 不存在` : policy.errors.join('；') });
  const failed = results.filter(r => !r.ok);
  const ms = Date.now() - t0, over = ms > budgetMs, slowWarning = ms > WARN_MS;
  results.forEach((r, i) => {
    ctx.out(`[${i + 1}/${results.length}] ${r.ok ? 'pass' : 'FAIL'}  ${r.label} · ${r.ms}ms · ${r.summary}`);
    if (!r.ok && r.detail) ctx.out(`${r.detail}\n`);
  });
  ctx.out(`推送前硬包：${results.length - failed.length}/${results.length} 通过，总耗时 ${ms}ms（预算 ${budgetMs}ms，快轨软告警线 ${WARN_MS}ms）${over ? ' · 超预算' : slowWarning ? ' · 超快轨线（只告警）' : ''}\n`);
  if (slowWarning && !over) ctx.warn('pre-push.slow', `总耗时 ${ms}ms，超过快轨软告警线 ${WARN_MS}ms（预算 ${budgetMs}ms 之内仍算通过）`, '各步耗时见上面的汇总；机器慢或待检文件多时属正常，要恢复 3 秒硬线加 --budget-ms 3000');
  const data = { passed: results.length - failed.length, total: results.length, ms, budgetMs, warnMs: WARN_MS, slowWarning, overBudget: over, withAffected: Boolean(withAffected),
    files: { staged: files.staged.length, pushed: files.pushed.length, deleted: files.deleted?.length ?? 0, base: files.base?.ref ?? null }, results: results.map(({ detail, ...r }) => r) };
  if (!failed.length && !over) return { data };
  return { exitCode: 4, data, error: new CliError('contract.pre-push', `${failed.length} 项检查未通过${over ? '，总耗时超预算' : ''}`, { hint: '按上面 FAIL 项的输出修完再推送；规范见 docs/dev-pre-push-and-gpu-smoke.md' }) };
}

export const command = defineCommand({
  name: 'pre-push-check',
  summary: '推送前双档硬包：默认快档（架构守卫、文件级环检、CI 分流单测、变更日志、合规扫描、ESLint、Python py_compile、env.vars、core-render 拆仓边界与轨道策略）与 --with-affected 变更域快测档，任一条不过或超预算即失败（Fail-Closed）',
  usage: ['node tools/pre-push-check.mjs [--budget-ms <毫秒>] [--with-affected]', 'npm run check:pre-push [-- --budget-ms <毫秒>] [--with-affected]'],
  description: [`默认快档硬超时 ${DEFAULT_BUDGET_MS}ms，--with-affected 变更域快测档默认 ${DEFAULT_AFFECTED_BUDGET_MS}ms（显式传 --budget-ms 时以用户指定为准）；子进程到预算还没结束连同进程树一并终止并判失败。超过 ${WARN_MS}ms 快轨软告警线只告警（slowWarning），不影响退出码。`,
    '待检文件 = 暂存区（git diff --cached）∪ 待推送提交（基点取上游 @{u}，没有上游时依次尝试 origin/<GITHUB_BASE_REF> 与 origin/main，都没有时只看暂存区）：ESLint / Python py_compile / 合规扫描只读新增、复制、修改、改名（ACMR），env.vars 触发与 --with-affected 分流同时纳入已删除路径（--diff-filter=D）。合规扫描对暂存区走 --staged，对待推送提交枚举 <基点>..HEAD 逐提交 blob 分层扫描并剔除与暂存区完全相同 (file, blobSha) 的冗余条目；变更日志、ESLint、Python py_compile、env.vars 与 core-render 拆仓边界均只检查暂存区 / HEAD 的 Git 快照（不读工作区、不写 __pycache__ 到工作区）。',
    '存在待检 .mjs 缺 eslint、或存在待检 .py 缺可用 Python 时判失败，不静默放行；代码或环境配置变更触发 env.vars 环境变量登记快照检查。',
    '--with-affected 复用 tests/ci/ci-filter.mjs 分流受影响的纯 Node 轻量测试域（无浏览器 / 无 FFmpeg）并要求 pass > 0、fail = 0、skipped = 0。',
    '规范见 docs/dev-pre-push-and-gpu-smoke.md。'],
  options: {
    'budget-ms': { type: 'integer', arg: '<毫秒>', min: 100, describe: `硬超时：子进程超时被终止、总耗时超过即退出 4（默认 ${DEFAULT_BUDGET_MS}，--with-affected 默认 ${DEFAULT_AFFECTED_BUDGET_MS}；写 ${WARN_MS} 即 3 秒硬线）` },
    'with-affected': { type: 'boolean', describe: `开启变更域快测档：按 ci-filter 分流只跑受影响的纯 Node 轻量单测域（默认预算升至 ${DEFAULT_AFFECTED_BUDGET_MS}ms）` },
  },
  exitCodes: { 0: '全部通过', 2: '用法错误', 4: '有检查未通过、子进程超预算被终止，或总耗时超预算' },
  run,
});

if (isMain(import.meta.url)) await runCli(command);
