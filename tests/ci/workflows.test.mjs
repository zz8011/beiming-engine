// .github/workflows 的 ci.yml、release.yml、conformance-5090.yml、cache-cleanup.yml 与 .github/dependabot.yml 的静态与行为核对：
// actions 固定到 40 位提交哈希并注明版本、每个 job 有时限、run 里不直接展开外部输入（防脚本注入）、
// 引用的仓库脚本都存在、必需的 job 都在、dependabot 覆盖 npm / pip（仅 tests/ci）/ GitHub Actions。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { parse as parseYaml } from '../../core/foundation/yaml.mjs';
import { REPO, makeRepo, runNode } from './helpers.mjs';
import { discover } from '../../tools/run-tests.mjs';
import { planCi, splitWindows, splitBeiming, splitAudioPy, splitEngine, splitCi, UNIT_LEGS, RENDER_LEGS, WINDOWS_LEGS } from './shards.mjs';
import { classifyCiPaths } from './ci-filter.mjs';
import { PHASES as SMOKE_PHASES } from './smoke-render.mjs';
import { INSTALL_SMOKE_PARTS } from '../../tools/smoke-packed-packages.mjs';
import {
  ACTIVE_SOURCE_RE,
  cleanMicrosoftAptSources,
  extractListLineUri,
  isMicrosoftUri,
  readActiveSourceFile,
} from '../../tools/ci/clean-microsoft-apt-sources.mjs';

const read = rel => fs.readFileSync(path.join(REPO, rel), 'utf8');
const WORKFLOWS = [
  '.github/workflows/ci.yml',
  '.github/workflows/release.yml',
  '.github/workflows/conformance-5090.yml',
  '.github/workflows/cache-cleanup.yml',
  '.github/workflows/pages.yml',
];
// 三个矩阵与三个汇总门要核对的各路都不手写在 ci.yml 里，统一取 filter 的分片计划（表在 tests/ci/shards.mjs）
const FULL = planCi({ full: true });

// 取出全部 run 脚本：{ file, line, text }（块标量按缩进收集）
export function runBlocks(text, file) {
  const lines = text.split(/\r?\n/), out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length + (lines[i].trimStart().startsWith('-') ? 2 : 0);
    if (!/^[|>][-+]?\s*$/.test(m[2])) { out.push({ file, line: i + 1, text: m[2] }); continue; }
    const body = [];
    for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || lines[j].search(/\S/) > indent); j++) body.push(lines[j]);
    out.push({ file, line: i + 1, text: body.join('\n') });
  }
  return out;
}

// job 名 → 这一段文本（只认 jobs: 下两格缩进的键）
function jobsOf(text) {
  const lines = text.split(/\r?\n/), jobs = {};
  let inJobs = false, cur = null;
  for (const l of lines) {
    if (/^jobs:\s*$/.test(l)) { inJobs = true; continue; }
    if (inJobs && /^\S/.test(l)) { inJobs = false; cur = null; }
    const m = inJobs && /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(l);
    if (m) { cur = m[1]; jobs[cur] = []; continue; }
    if (cur) jobs[cur].push(l);
  }
  return Object.fromEntries(Object.entries(jobs).map(([k, v]) => [k, v.join('\n')]));
}

// 两个汇总门脚本各自有明确的状态条件，checkout 的准备与取证另由镜像契约覆盖。
// 汇总门的 run 步骤只有「镜像探测、镜像取证、取消兜底、主校验」四个；多出来的 run 不受这两道状态条件约束，能让被取消或失败的汇总门照样变绿。
const GATE_RUN_STEPS = 4;
function gateScripts(job) {
  assert.equal(job.steps.filter(step => step.run !== undefined).length, GATE_RUN_STEPS, '汇总门的 run 步骤总数须保持四个');
  return ['cancelled()', 'always() && !cancelled()'].map(condition => {
    const matches = job.steps.filter(step => step.if === condition);
    assert.equal(matches.length, 1, `汇总门须有唯一 ${condition} 步骤`);
    return matches[0].run;
  });
}

test('gateScripts：汇总门的 run 步骤总数与两道状态条件各自独立把关（负向变异）', () => {
  const unit = parseYaml(read('.github/workflows/ci.yml')).jobs.unit;
  const mutate = change => {
    const job = structuredClone(unit);
    change(job);
    return job;
  };
  const indexOf = (job, predicate) => job.steps.findIndex(predicate);
  assert.equal(gateScripts(unit).length, 2);
  const rejected = {
    '多一个无条件 run': job => job.steps.push({ run: 'exit 0' }),
    '多一个 always() 的 run': job => job.steps.push({ if: 'always()', run: 'exit 0' }),
    '重复的取消兜底': job => job.steps.push({ if: 'cancelled()', run: 'exit 1' }),
    '删掉主校验': job => job.steps.splice(indexOf(job, step => step.if === 'always() && !cancelled()'), 1),
    // 总数不变、只换掉内容：这一步只能由「唯一条件步骤」拦住
    '用重复的取消兜底顶替镜像取证': job => {
      job.steps.splice(indexOf(job, step => step.run?.includes('$CI_MIRROR_RECORD')), 1);
      job.steps.push({ if: 'cancelled()', run: 'exit 1' });
    },
  };
  for (const [label, change] of Object.entries(rejected)) {
    assert.throws(() => gateScripts(mutate(change)), assert.AssertionError, label);
  }
});

test('全部工作流与 dependabot.yml 均为合法 YAML（真实解析器核验，杜绝普通标量花括号等语法错误）', () => {
  for (const f of [...WORKFLOWS, '.github/dependabot.yml']) {
    const doc = parseYaml(read(f), { strict: true, uniqueKeys: true });
    assert.ok(doc && typeof doc === 'object', `${f} YAML 解析结果必须是对象`);
  }
});

test('actions 都固定到 40 位提交哈希，行尾注明版本；本仓库的可复用工作流用相对路径', () => {
  for (const f of WORKFLOWS) {
    for (const [i, l] of read(f).split(/\r?\n/).entries()) {
      const m = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/.exec(l);
      if (!m) continue;
      if (m[1].startsWith('./')) { assert.ok(fs.existsSync(path.join(REPO, m[1])), `${f}:${i + 1} 引用的 ${m[1]} 不存在`); continue; }
      assert.match(m[1], /^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40}$/, `${f}:${i + 1} 没有固定到提交哈希：${m[1]}`);
      assert.match(m[2], /#\s*v\d+(\.\d+){0,2}\b/, `${f}:${i + 1} 行尾要注明对应版本（# vX.Y.Z）`);
    }
  }
});

test('同一个 action 在各处用同一个哈希（dependabot 升级时不会只改一半）', () => {
  const seen = new Map();
  for (const f of WORKFLOWS) {
    for (const m of read(f).matchAll(/uses:\s*([\w.-]+\/[\w.-]+)(?:\/[\w./-]+)?@([0-9a-f]{40})/g)) {
      if (seen.has(m[1])) assert.equal(m[2], seen.get(m[1]), `${m[1]} 在 ${f} 里用了不同的哈希`);
      seen.set(m[1], m[2]);
    }
  }
  assert.ok(seen.size >= 5);
});

// 逐键收集 YAML 标量值（覆盖单行、跨行缩进续行与块标量 |/>），供状态函数守卫检查跨行 ${{ ... }} 表达式
function scanNonIfStatusFns(text, rel) {
  const statusFnRe = /\b(?:cancelled|always|success|failure)\s*\(/;
  const lines = text.split(/\r?\n/);
  const stripComment = s => {
    let quote = null;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (quote) {
        if (quote === '"' && c === '\\') { i++; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i);
    }
    return s;
  };
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const clean = stripComment(raw);
    const m = /^(\s*)(?:-\s+)?([A-Za-z0-9_.-]+):\s*(.*)$/.exec(clean);
    if (!m) continue;
    const keyIndent = m[1].length + (clean.trimStart().startsWith('-') ? 2 : 0);
    const key = m[2];
    const rest = m[3].trim();
    const isBlock = /^[|>][-+]?$/.test(rest);
    const body = isBlock ? [] : [rest];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const nextRaw = lines[j];
      if (nextRaw.trim() === '') { body.push(''); continue; }
      const nextIndent = nextRaw.search(/\S/);
      if (nextIndent <= keyIndent) break;
      if (!isBlock) {
        const nextClean = stripComment(nextRaw);
        if (/^\s*(?:-\s+)?[A-Za-z0-9_.-]+:\s*/.test(nextClean)) break;
        body.push(nextClean);
      } else {
        body.push(nextRaw);
      }
    }
    entries.push({ key, line: i + 1, value: body.join('\n') });
    if (isBlock) i = j - 1;
  }
  const bad = [];
  for (const e of entries) {
    if (e.key === 'if') continue;
    for (const expr of e.value.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
      if (statusFnRe.test(expr[1])) bad.push(`${rel}:${e.line} ${e.key}: ${expr[0].replace(/\s+/g, ' ')}`);
    }
  }
  return bad;
}

test('工作流里状态检查函数（cancelled / always / success / failure）只允许出现在 if: 条件中，禁止写进非 if: 表达式（含跨行表达式）', () => {
  // 守卫自检：跨行非 if: 表达式必被拦截，跨行 if: 块标量正常放行
  assert.equal(scanNonIfStatusFns('jobs:\n  a:\n    steps:\n      - env:\n          BAD: |\n            ${{\n              cancelled()\n            }}\n', 'synthetic.yml').length, 1);
  assert.equal(scanNonIfStatusFns('jobs:\n  a:\n    steps:\n      - if: >-\n          !cancelled() &&\n          always()\n        run: echo ok\n', 'synthetic.yml').length, 0);
  const wfDir = path.join(REPO, '.github/workflows');
  const files = fs.readdirSync(wfDir).filter(f => f.endsWith('.yml') || f.endsWith('.yaml')).sort();
  assert.ok(files.length >= 3, '应扫描到至少 3 个工作流文件');
  const bad = files.flatMap(name => scanNonIfStatusFns(read(`.github/workflows/${name}`), `.github/workflows/${name}`));
  assert.deepEqual(bad, [], `GitHub Actions 状态检查函数禁止出现在非 if: 表达式中：\n${bad.join('\n')}`);
});

// 扫描工作流顶层 env: 与各作业级 jobs.<id>.env: 中非法引用 runner 上下文的 ${{ ... }} 表达式
// （GitHub Actions 仅允许在 steps[*] 级上下文引用 runner.*，写入顶层或 job 级 env 会导致整个工作流解析失败）
function scanTopOrJobEnvRunnerCtx(text, rel) {
  const doc = parseYaml(text, { strict: true, uniqueKeys: true });
  const scopes = [];
  if (doc?.env && typeof doc.env === 'object' && !Array.isArray(doc.env)) scopes.push(['env', doc.env]);
  if (doc?.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs)) {
    for (const [jobId, job] of Object.entries(doc.jobs)) {
      if (job?.env && typeof job.env === 'object' && !Array.isArray(job.env)) {
        scopes.push([`jobs.${jobId}.env`, job.env]);
      }
    }
  }
  const bad = [];
  const runnerCtxRe = /(?<![.\w-])runner(?![\w-])/i;
  for (const [scope, envObj] of scopes) {
    for (const [key, val] of Object.entries(envObj)) {
      if (typeof val !== 'string') continue;
      for (const expr of val.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
        const withoutQuotes = expr[1].replace(/'(?:''|[^'])*'/g, "''");
        if (runnerCtxRe.test(withoutQuotes)) {
          bad.push(`${rel} ${scope}.${key}: ${expr[0].replace(/\s+/g, ' ')}`);
        }
      }
    }
  }
  return bad;
}

test('工作流顶层 env: 与作业级 jobs.<id>.env: 禁止引用 runner 上下文（仅允许在 steps[*] 内引用 runner.*）', () => {
  // 守卫自检：顶层 env / 作业级 env（含跨行块标量与下标访问）必被拦截；step 级 env 与非 runner 上下文正常放行
  assert.equal(scanTopOrJobEnvRunnerCtx('env:\n  BAD: ${{ runner.temp }}/x\njobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo ok\n', 'synthetic.yml').length, 1);
  assert.equal(scanTopOrJobEnvRunnerCtx('jobs:\n  build-r3d:\n    runs-on: ubuntu-24.04\n    env:\n      CARGO_TARGET_DIR: ${{ runner.temp }}/r3d-target\n    steps:\n      - run: echo ok\n', 'synthetic.yml').length, 1);
  assert.equal(scanTopOrJobEnvRunnerCtx('jobs:\n  a:\n    runs-on: ubuntu-24.04\n    env:\n      MULTI: |\n        ${{\n          runner[\'os\']\n        }}\n    steps:\n      - run: echo ok\n', 'synthetic.yml').length, 1);
  assert.equal(scanTopOrJobEnvRunnerCtx('jobs:\n  a:\n    runs-on: ubuntu-24.04\n    env:\n      OK_NEEDS: ${{ needs.guard.outputs.runner }}\n      OK_LITERAL: ${{ \'runner.temp\' }}\n    steps:\n      - env:\n          CARGO_TARGET_DIR: ${{ runner.temp }}/r3d-target\n        run: echo ok\n', 'synthetic.yml').length, 0);
  const wfDir = path.join(REPO, '.github/workflows');
  const files = fs.readdirSync(wfDir).filter(f => f.endsWith('.yml') || f.endsWith('.yaml')).sort();
  assert.ok(files.length >= 3, '应扫描到至少 3 个工作流文件');
  const bad = files.flatMap(name => scanTopOrJobEnvRunnerCtx(read(`.github/workflows/${name}`), `.github/workflows/${name}`));
  assert.deepEqual(bad, [], `GitHub Actions 顶层 env 与作业级 jobs.<id>.env 禁止引用 runner 上下文：\n${bad.join('\n')}`);
});

test('ci.yml：check 对 PR / push 变更文件执行 lint-changed 强阻断，禁止删除或 continue-on-error 吞红', () => {
  const text = read('.github/workflows/ci.yml');
  const jobs = jobsOf(text);
  assert.match(jobs.check, /改动文件静态检查（Fail-Closed）/);
  assert.match(jobs.check, /PR_BASE_SHA: \$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.base\.sha \|\| '' \}\}/);
  assert.match(jobs.check, /PUSH_BEFORE_SHA: \$\{\{ github\.event_name == 'push' && github\.event\.before \|\| '' \}\}/);
  assert.match(jobs.check, /node tools\/repo-check\/lint-changed\.mjs --base "\$LINT_BASE"/);
  const parsed = parseYaml(text, { strict: true, uniqueKeys: true });
  const step = parsed.jobs.check.steps.find((candidate) => candidate.run?.includes('tools/repo-check/lint-changed.mjs'));
  assert.ok(step, 'check 必须保留 lint-changed.mjs 步骤');
  assert.equal(step.if, undefined, 'lint-changed 不得被条件跳过');
  assert.equal(step['continue-on-error'], undefined, 'lint-changed 不得吞红');
});

test('ci.yml：check 作业配置按 fonts/fonts.lock.json 精确键控的 .cache/fonts 缓存（无 restore-keys、零重试、保留子集生成与 SHA-256 校验）', () => {
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });
  const cacheAction = 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9';
  const expectedKey = "fonts-wonderx-${{ hashFiles('fonts/fonts.lock.json') }}";
  const assertCheckFontCache = (job) => {
    const steps = job.steps ?? [];
    const checkoutIdx = steps.findIndex(s => String(s.uses).startsWith('actions/checkout@'));
    const cacheIdx = steps.findIndex(s => String(s.uses).startsWith('actions/cache@') && s.with?.path === '.cache/fonts');
    const fetchIdx = steps.findIndex(s => typeof s.run === 'string' && s.run.includes('tools/fonts/fetch.mjs'));
    assert.ok(cacheIdx >= 0, 'check 作业缺少 .cache/fonts actions/cache 步骤');
    assert.ok(checkoutIdx >= 0 && checkoutIdx < cacheIdx && cacheIdx < fetchIdx, 'check 作业字体缓存必须位于 checkout 之后、tools/fonts/fetch.mjs 之前');
    const cacheStep = steps[cacheIdx];
    assert.equal(cacheStep.uses, cacheAction, 'check 作业字体缓存 actions/cache 必须锁定 40 位 commit SHA');
    assert.equal(cacheStep.if, "runner.environment != 'self-hosted'", 'check 作业云端字体缓存须排除自托管');
    assert.equal(cacheStep.with?.key, expectedKey, 'check 作业字体缓存键必须精确绑定 fonts/fonts.lock.json 哈希');
    assert.equal(cacheStep.with?.['restore-keys'], undefined, 'check 作业字体缓存严禁配置模糊 restore-keys');
    const fetchStep = steps[fetchIdx];
    assert.doesNotMatch(fetchStep.run, /--timeout|\bretry\b|\bfor\s+\w+\s+in\s+1\s+2/i, 'check 作业字体拉取严禁放宽超时或加盲目重试');
    assert.match(fetchStep.run, /node tools\/fonts\/subset\.mjs films\/wonderx-m0/, 'check 作业不得跳过 wonderx-m0 子集生成');
    assert.match(fetchStep.run, /node tools\/fonts\/subset\.mjs films\/wonderx\b/, 'check 作业不得跳过 wonderx 子集生成');
  };
  assertCheckFontCache(parsed.jobs.check);
  const renderFontCache = parsed.jobs.render.steps.find(s => String(s.uses).startsWith('actions/cache@') && s.with?.path === '.cache/fonts');
  assert.notEqual(renderFontCache?.with?.key, expectedKey, 'check 只拉取 4/9 字体，不得与 render 全量字体缓存共用同一不可变键');
  // 负向变异：删缓存、改键名、加 restore-keys、删 subset.mjs 均必红
  const mutateCheck = (fn) => {
    const copy = structuredClone(parsed.jobs.check);
    fn(copy);
    assert.throws(() => assertCheckFontCache(copy), assert.AssertionError);
  };
  mutateCheck(j => { j.steps = j.steps.filter(s => s.with?.path !== '.cache/fonts'); });
  mutateCheck(j => { j.steps.find(s => s.with?.path === '.cache/fonts').with.key = 'fonts-static'; });
  mutateCheck(j => { j.steps.find(s => s.with?.path === '.cache/fonts').with['restore-keys'] = 'fonts-'; });
  mutateCheck(j => { const f = j.steps.find(s => s.run?.includes('tools/fonts/fetch.mjs')); f.run = f.run.replace('--only ', '--timeout 1200 --only '); });
  mutateCheck(j => { const f = j.steps.find(s => s.run?.includes('tools/fonts/fetch.mjs')); f.run = f.run.split('\n').filter(l => !l.includes('wonderx-m0')).join('\n'); });
});

test('ci.yml：十五个 job 都在（含路径过滤 filter、Rust 内核 rust 与汇总门 rust-gate、Node 22 分片 unit-matrix 与汇总门 unit、轻量纯单测 unit-node24 与 smoke-render、env-smoke、windows-paths 非矩阵汇总门，实跑 Blender 测试的独立检查 blender，以及真实 Python 3.9 的独立冒烟 py39-compat-smoke），各有时限；权限只读；windows-paths 用 PowerShell 且去掉 Git Bash；环境自检三平台', () => {
  const text = read('.github/workflows/ci.yml'), jobs = jobsOf(text);
  assert.deepEqual(Object.keys(jobs), ['filter', 'rust', 'rust-gate', 'unit-matrix', 'unit', 'unit-node24', 'check', 'render', 'smoke-render', 'env-smoke-matrix', 'env-smoke', 'windows-paths-matrix', 'windows-paths', 'blender', 'py39-compat-smoke']);
  const parsedCi = parseYaml(text, { strict: true, uniqueKeys: true });
  const ciJobs = parsedCi.jobs;
  // pull_request 必须补齐 ready_for_review，保证 Draft 转为 Ready for review 时立即触发完整门禁
  assert.deepEqual(parsedCi.on.pull_request?.types, ['opened', 'synchronize', 'reopened', 'ready_for_review'], 'pull_request.types 必须包含 opened / synchronize / reopened / ready_for_review');
  // blender：取锁定的 Blender 实跑 beiming/sources/blender 测试；独立检查，不进五个汇总门，不跟 filter 分流；release.yml 复用与 Draft PR（非 CI_FULL_ONLY）时不跑
  assert.match(jobs.blender, /node tools\/env\/fetch-blender\.mjs --dir /);
  assert.match(jobs.blender, /key: blender-linux-x64-\$\{\{ steps\.blender-lock\.outputs\.package_sha256 \}\}/);
  assert.match(jobs.blender, /echo "BEIMING_BLENDER=\$bin" >> "\$GITHUB_ENV"/);
  assert.match(jobs.blender, /BLENDER_USER_RESOURCES=\$RUNNER_TEMP\//);
  assert.match(jobs.blender, /c\?\.status !== "pass"/, 'blender.runtime 要判成通过，提示或告警都不算');
  assert.match(jobs.blender, /node --test [^\n]*\\\n[^\n]*--test-reporter=tap[^\n]*\\\n\s*'beiming\/sources\/blender\/\*\.test\.mjs'/);
  assert.match(jobs.blender, /\n {10}node tests\/ci\/blender-skips\.mjs "\$RUNNER_TEMP\/blender\.tap"\n/, '跳过判定交给可测试的 tests/ci/blender-skips.mjs');
  assert.doesNotMatch(jobs.blender, /grep/, '文件读不了时 grep 放进 if 会放行，要用 Node 读回判');
  assert.equal(ciJobs.blender.if, "toJSON(inputs.from_call) == 'null' && (github.event_name != 'pull_request' || !github.event.pull_request.draft || vars.CI_FULL_ONLY == 'true')", 'blender 只在直接触发的非 Draft（或 CI_FULL_ONLY=true）CI 里跑');
  assert.equal(ciJobs.blender.needs, undefined, 'blender 不依赖 filter、不按路径跳过');
  for (const gate of ['unit', 'smoke-render', 'env-smoke', 'windows-paths', 'rust-gate']) assert.doesNotMatch(jobs[gate], /needs: [^\n]*\bblender\b/, `blender 不并进汇总门 ${gate}`);
  // py39-compat-smoke：真实 Python 3.9 上跑全量 AST 守卫与纯标准库导入冒烟；独立检查，不进汇总门，无 retry、无 continue-on-error
  assert.match(jobs['py39-compat-smoke'], /python-version: '3\.9'/);
  assert.match(jobs['py39-compat-smoke'], /assert sys\.version_info\[:2\] == \(3, 9\)/, '必须断言解释器确为 3.9');
  assert.match(jobs['py39-compat-smoke'], /python -m unittest tests\/tools\/test_packed_py39_compat\.py -v/);
  assert.match(jobs['py39-compat-smoke'], /PY39_IMPORT_OK/);
  assert.match(jobs['py39-compat-smoke'], /python -m compileall -q engine tools/);
  assert.equal(ciJobs['py39-compat-smoke'].if, "toJSON(inputs.from_call) == 'null'", 'py39-compat-smoke 被 release.yml 复用时跳过');
  assert.equal(ciJobs['py39-compat-smoke']['runs-on'], 'ubuntu-24.04');
  assert.equal(ciJobs['py39-compat-smoke'].needs, undefined, 'py39-compat-smoke 不依赖 filter、不按路径跳过');
  for (const gate of ['unit', 'smoke-render', 'env-smoke', 'windows-paths', 'rust-gate']) assert.doesNotMatch(jobs[gate], /needs: [^\n]*\bpy39-compat-smoke\b/, `py39-compat-smoke 不并进汇总门 ${gate}`);
  assert.match(jobs.filter, /timeout-minutes: 5\b/);
  assert.match(jobs.filter, /fetch-depth: 0\b/);
  assert.match(jobs.filter, /CI_FULL_ONLY: \$\{\{ vars\.CI_FULL_ONLY \}\}/);
  assert.match(jobs.filter, /PR_DRAFT: \$\{\{ github\.event\.pull_request\.draft \}\}/);
  assert.match(jobs.filter, /RENDER_RUNNER_MODE: \$\{\{ steps\.runner\.outputs\.use_isolated_render \}\}/);
  assert.match(jobs.filter, /\[ -n "\$FROM_CALL" \]/, 'classify 与 runner 一致：任何非空 FROM_CALL 都按 workflow_call 复用全量执行');
  assert.match(jobs.filter, /\[ "\$CI_FULL_ONLY" = "true" \]; then\n {12}node tests\/ci\/ci-filter\.mjs --full --render-runner "\$RENDER_RUNNER_MODE" >> "\$GITHUB_OUTPUT"\n/);
  assert.match(jobs.filter, /docs_or_site_only: \$\{\{ steps\.classify\.outputs\.docs_or_site_only \}\}/);
  assert.match(jobs.filter, /run_render: \$\{\{ steps\.classify\.outputs\.run_render \}\}/);
  assert.match(jobs.filter, /run_windows: \$\{\{ steps\.classify\.outputs\.run_windows \}\}/);
  assert.match(jobs.filter, /run_env_smoke: \$\{\{ steps\.classify\.outputs\.run_env_smoke \}\}/);
  assert.match(jobs.filter, /run_rust: \$\{\{ steps\.classify\.outputs\.run_rust \}\}/);
  assert.match(jobs.filter, /is_draft: \$\{\{ steps\.classify\.outputs\.is_draft \}\}/);
  assert.match(jobs.filter, /- id: classify\b|id: classify\b/);
  assert.match(jobs.filter, /FROM_CALL: \$\{\{ inputs\.from_call \}\}/);
  assert.match(jobs.filter, /BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(jobs.filter, /HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.match(jobs.filter, /set -euo pipefail/);
  assert.match(jobs.filter, /plan: \$\{\{ steps\.classify\.outputs\.plan \}\}/);
  assert.match(jobs.filter, /git diff -z --name-only --no-renames "\$BASE_SHA\.\.\.\$HEAD_SHA" \| node tests\/ci\/ci-filter\.mjs --null --tree-ref HEAD --tia "\$\{draft_flag\[@\]\}" --render-runner "\$RENDER_RUNNER_MODE" >> "\$GITHUB_OUTPUT"/);
  assert.match(text, /\n {6}from_call:\n(?: {8}.*\n)*? {8}type: boolean\n(?: {8}.*\n)*? {8}default: true\n/, 'ci.yml 的 workflow_call 要有布尔哨兵 from_call，默认 true');
  assert.match(jobs['unit-node24'], /needs: filter\b/, 'unit-node24 要依赖 filter');
  assert.match(jobs['unit-node24'], /if: needs\.filter\.outputs\.docs_or_site_only != 'true'/, 'unit-node24 仅对纯文档/作品站 PR 跳过，纯后端逻辑与 Draft PR 仍须保留运行');
  assert.match(jobs.render, /needs: filter\b/, 'render 要依赖 filter');
  assert.match(jobs.render, /if: needs\.filter\.outputs\.run_render == 'true' && needs\.filter\.outputs\.is_draft != 'true'/, 'render 要按 filter.outputs.run_render 与非 Draft 门控');
  assert.match(jobs['env-smoke-matrix'], /needs: filter\b/, 'env-smoke-matrix 要依赖 filter');
  assert.match(jobs['env-smoke-matrix'], /if: needs\.filter\.outputs\.run_env_smoke == 'true' && needs\.filter\.outputs\.is_draft != 'true'/, 'env-smoke-matrix 要按 filter.outputs.run_env_smoke 与非 Draft 门控');
  assert.match(jobs.rust, /needs: filter\b/, 'rust 要依赖 filter');
  assert.match(jobs.rust, /if: needs\.filter\.outputs\.run_rust == 'true' && needs\.filter\.outputs\.is_draft != 'true'/, 'rust 要按 filter.outputs.run_rust 与非 Draft 门控');
  assert.match(jobs['rust-gate'], /needs: \[filter, rust\]/);
  assert.match(jobs['rust-gate'], /if: always\(\)/);
  assert.match(jobs['rust-gate'], /RUN_RUST: \$\{\{ needs\.filter\.outputs\.run_rust \}\}/);
  assert.match(jobs['rust-gate'], /if \[ "\$RUN_RUST" = false \] && \[ "\$RUST_RESULT" = skipped \]/);
  assert.match(jobs['windows-paths-matrix'], /needs: filter\b/, 'windows-paths-matrix 要依赖 filter');
  assert.match(jobs['windows-paths-matrix'], /if: needs\.filter\.outputs\.run_windows == 'true' && needs\.filter\.outputs\.is_draft != 'true'/, 'windows-paths-matrix 要按 filter.outputs.run_windows 与非 Draft 门控');
  // unit-node24 只跑不依赖浏览器/FFmpeg 的纯单测域，不得安装浏览器、FFmpeg、apt 依赖或字体
  assert.match(jobs['unit-node24'], /node-version: '24'/);
  assert.match(jobs['unit-node24'], /python-version: '3\.12'/);
  assert.match(jobs['unit-node24'], /node tools\/run-tests\.mjs --parallel --timeout 900 --require python\b/);
  assert.doesNotMatch(jobs['unit-node24'], /playwright-core|FFMPEG_URL|beiming-ffmpeg|beiming-apt|tools\/fonts\/fetch\.mjs/, 'unit-node24 不得安装浏览器、FFmpeg 或字体');
  assert.equal(ciJobs['env-smoke-matrix'].name, 'env-smoke (${{ matrix.os }}, ${{ matrix.part }})', 'env-smoke-matrix 任务名须保持 env-smoke (${{ matrix.os }}, ${{ matrix.part }})');
  assert.equal(ciJobs['env-smoke-matrix']['runs-on'], '${{ matrix.os }}', 'env-smoke-matrix 直接按 matrix.os 选托管运行器');
  assert.deepEqual(
    ciJobs['env-smoke-matrix'].strategy.matrix,
    { os: ['ubuntu-24.04', 'windows-2025'], part: [...INSTALL_SMOKE_PARTS] },
    'env-smoke-matrix 固定跑 Linux 与 Windows × INSTALL_SMOKE_PARTS 全部无损分片',
  );
  assert.equal(ciJobs['env-smoke-matrix'].steps.find(s => String(s.uses).startsWith('actions/upload-artifact@'))?.with?.name, 'env-smoke-${{ matrix.os }}-${{ matrix.part }}', 'env-smoke-matrix 产物名须含 matrix.os 与 matrix.part 防冲突');
  assert.match(jobs['env-smoke-matrix'], /SMOKE_PART: \$\{\{ matrix\.part \}\}/, 'env-smoke-matrix 须经 env 传递 SMOKE_PART，不在 run 中内联展开');
  assert.match(jobs['env-smoke-matrix'], /node tools\/smoke-packed-packages\.mjs --install --part "\$SMOKE_PART" --without-webgpu --json > out\/ci\/install-smoke\.json/);
  assert.match(jobs['env-smoke-matrix'], /hashFiles\('tools\/env\/doctor\.mjs'\) != ''/);
  assert.match(jobs['env-smoke'], /needs: \[filter, env-smoke-matrix\]/);
  assert.match(jobs['env-smoke'], /if: always\(\)/);
  assert.match(jobs['env-smoke'], /test "\$FILTER_RESULT" = success/);
  assert.match(jobs['env-smoke'], /test "\$ENV_RESULT" = success/);
  assert.match(jobs['env-smoke'], /RUN_ENV_SMOKE: \$\{\{ needs\.filter\.outputs\.run_env_smoke \}\}/);
  assert.match(jobs['env-smoke'], /if \[ "\$RUN_ENV_SMOKE" = false \] && \[ "\$ENV_RESULT" = skipped \]/);
  assert.match(jobs['windows-paths'], /RUN_WINDOWS: \$\{\{ needs\.filter\.outputs\.run_windows \}\}/);
  assert.match(jobs['windows-paths'], /if \[ "\$RUN_WINDOWS" = false \] && \[ "\$WINDOWS_RESULT" = skipped \]/);
  // 真实执行 smoke-render、env-smoke 与 windows-paths 汇总门脚本，核验状态组合、矩阵单路取消拦截与 REST API 最终一致性轮询
  const gateSpecs = [
    ['smoke-render', 'RENDER_RESULT', 'RUN_RENDER', 'render', [
      'unit-node24-a', 'unit-node24-b', 'unit-node24-c',
      'render (golden)', 'render (smoke)', 'render (tests-beiming-a)', 'render (tests-engine-a)', 'render (tests-engine-b)',
      'render (tests-render-env)', 'render (tests-beiming-b)', 'render (tests-beiming-c)',
      'render (tests-rest-a)', 'render (tests-rest-b)', 'render (tests-audio-a)', 'render (tests-audio-b)',
    ], 'UNIT_NODE24_RESULT'],
    ['env-smoke', 'ENV_RESULT', 'RUN_ENV_SMOKE', 'env-smoke',
      ['ubuntu-24.04', 'windows-2025'].flatMap(osName => INSTALL_SMOKE_PARTS.map(part => `env-smoke (${osName}, ${part})`)),
    null],
    ['windows-paths', 'WINDOWS_RESULT', 'RUN_WINDOWS', 'windows-paths', [
      'windows-paths (core)', 'windows-paths (tests-audio-py-a)', 'windows-paths (tests-audio-py-b)',
      'windows-paths (tests-audio-py-c)', 'windows-paths (tests-rest-a)', 'windows-paths (tests-rest-b)',
      'windows-paths (tests-beiming-a)', 'windows-paths (tests-beiming-b)', 'windows-paths (tests-offscreen-a)',
      'windows-paths (tests-offscreen-b)', 'windows-paths (tests-core-media-a)', 'windows-paths (tests-core-media-b)',
      'windows-paths (tests-api-prod)', 'windows-paths (tests-other)', 'windows-paths (tests-bench)',
    ], null],
    ['rust-gate', 'RUST_RESULT', 'RUN_RUST', 'rust', ['rust (core-render, default)', 'rust (core-render, script-runtime)'], null],
  ];
  let sharedCheckLegsTail = null;
  for (const [jobName, resultVar, runFlagVar, prefix, expectedLegs, extraResultVar] of gateSpecs) {
    assert.match(jobs[jobName], /\n {4}permissions:\n {6}contents: read\n {6}actions: read\n/, `${jobName} 需要只读 actions: read 以核对矩阵各路实际结论`);
    assert.match(jobs[jobName], /\n {6}- name: 工作流被取消时强制失败\n {8}if: cancelled\(\)\n/, `${jobName} 必须包含 if: cancelled() 强制失败步骤`);
    assert.match(jobs[jobName], /\n {6}- name: [^\n]+\n {8}if: always\(\) && !cancelled\(\)\n/, `${jobName} 的主汇总校验步骤必须声明 if: always() && !cancelled()`);
    assert.doesNotMatch(jobs[jobName], /WORKFLOW_CANCELLED/, `${jobName} 不得在 env 或脚本中使用非法的 WORKFLOW_CANCELLED`);
    assert.match(jobs[jobName], /NEEDS_RESULTS: \$\{\{ toJson\(needs\.\*\.result\) \}\}/, `${jobName} 必须透传 needs.*.result`);
    assert.match(jobs[jobName], /GH_TOKEN: \$\{\{ github\.token \}\}/, `${jobName} 必须透传 github.token 给 gh api`);
    assert.match(read('tests/ci/gate-legs.mjs'), /\/actions\/runs\/\$\{env\.GITHUB_RUN_ID\}\/jobs\?filter=all&per_page=100/, `${jobName} 共用脚本必须跨 attempt 查询完整运行的全部 job，避免局部重跑误判先前成功腿缺失`);
    assert.match(jobs[jobName], /node tests\/ci\/gate-legs\.mjs\n/, `${jobName} 要调用共用的 tests/ci/gate-legs.mjs，不再各抄一份逻辑`);
    assert.doesNotMatch(jobs[jobName], /gh api|check_legs/, `${jobName} 里不得再内联查询与判定逻辑`);
    assert.match(jobs[jobName], /sparse-checkout: tests\/ci\/gate-legs\.mjs/, `${jobName} 要检出共用脚本`);
    assert.match(jobs[jobName], /ref: \$\{\{ github\.sha \}\}/, `${jobName} 要从与工作流定义同一提交取脚本（旧标签里没有它）`);
    assert.doesNotMatch(read('tests/ci/gate-legs.mjs'), /\/attempts\/\$\{GITHUB_RUN_ATTEMPT\}\/jobs/, `${jobName} 不得只查单次 attempt 的 jobs（会拒绝成功的 Re-run failed jobs）`);
    // env-smoke 的两个平台是手写的；smoke-render 与 windows-paths 要核对的各路取 filter 的分片计划（按分流计划真跑汇总门见本文件 unit 汇总门一测）
    const planKey = { 'smoke-render': 'render_gate', 'windows-paths': 'windows_gate' }[jobName];
    const declaredLegs = planKey ? [...(jobName === 'smoke-render' ? ["${{ fromJSON(needs.filter.outputs.plan || '{}').unit24_gate }}"] : []), `\${{ fromJSON(needs.filter.outputs.plan || '{}').${planKey} }}`] : expectedLegs;
    const block = /\n {10}EXPECTED_LEGS:(?: \|\n((?: {12}[^\n]+\n)+)| ([^\n]+)\n)/.exec(jobs[jobName]).slice(1).find(Boolean);
    assert.deepEqual(block.trim().split(/\r?\n/).map(s => s.trim()), declaredLegs, `${jobName} 的 EXPECTED_LEGS 必须与上游矩阵各路逐项一致`);
    if (planKey) assert.deepEqual(FULL[planKey].split('\n'), expectedLegs.slice(jobName === 'smoke-render' ? 3 : 0), `${jobName} 全量计划的各路必须与本处列的逐项一致`);
    const [cancelScript, script] = gateScripts(parseYaml(read('.github/workflows/ci.yml')).jobs[jobName]);
    assert.ok(cancelScript && script, `${jobName} 应有完整的取消兜底与主汇总校验脚本`);
    const checkStart = script.indexOf('if [ -n "${JOBS_JSON_FILE:-}" ] || [ "${GITHUB_ACTIONS:-}" = true ]; then');
    assert.ok(checkStart > 0, `${jobName} 缺少矩阵 API 结论核验段`);
    const checkTail = script.slice(checkStart);
    if (sharedCheckLegsTail === null) sharedCheckLegsTail = checkTail;
    else assert.equal(checkTail, sharedCheckLegsTail, `${jobName} 的 调用共用脚本的写法必须与其他汇总门保持逐字一致`);
    const okExtra = extraResultVar ? { [extraResultVar]: 'success', DOCS_OR_SITE_ONLY: 'false' } : {};
    const skipExtra = extraResultVar ? { [extraResultVar]: 'skipped', DOCS_OR_SITE_ONLY: 'true' } : {};
    const baseEnv = {
      ...process.env,
      GITHUB_ACTIONS: '',
      JOBS_JSON_FILE: '',
      IS_DRAFT: 'false',
      NEEDS_RESULTS: extraResultVar ? '["success","success","success"]' : '["success","success"]',
      GATE_PREFIX: prefix,
      EXPECTED_LEGS: expectedLegs.join('\n'),
      ...okExtra,
    };
    assert.match(jobs[jobName], /IS_DRAFT: \$\{\{ needs\.filter\.outputs\.is_draft \}\}/, `${jobName} 必须透传 filter.outputs.is_draft 防止 Draft 伪绿`);
    const cases = [
      [{ FILTER_RESULT: 'success', [runFlagVar]: 'true', [resultVar]: 'success', ...okExtra }, 0],
      [{ FILTER_RESULT: 'success', [runFlagVar]: 'false', [resultVar]: 'skipped', ...skipExtra, NEEDS_RESULTS: extraResultVar ? '["success","skipped","skipped"]' : '["success","skipped"]' }, 0],
      // Draft PR：路径本身合法跳过（run=false）仍放行；因 Draft 延后重型矩阵（IS_DRAFT=true && run=true && skipped）必须显式退出 1 绝不伪造绿灯
      [{ FILTER_RESULT: 'success', IS_DRAFT: 'true', [runFlagVar]: 'false', [resultVar]: 'skipped', ...skipExtra, NEEDS_RESULTS: extraResultVar ? '["success","skipped","skipped"]' : '["success","skipped"]' }, 0],
      [{ FILTER_RESULT: 'success', IS_DRAFT: 'true', [runFlagVar]: 'true', [resultVar]: 'skipped', ...(extraResultVar ? okExtra : {}), NEEDS_RESULTS: extraResultVar ? '["success","success","skipped"]' : '["success","skipped"]' }, 1],
      [{ FILTER_RESULT: 'success', [runFlagVar]: 'true', [resultVar]: 'skipped', ...skipExtra, NEEDS_RESULTS: extraResultVar ? '["success","skipped","skipped"]' : '["success","skipped"]' }, 1],
      [{ FILTER_RESULT: 'success', [runFlagVar]: '', [resultVar]: 'skipped', ...skipExtra, NEEDS_RESULTS: extraResultVar ? '["success","skipped","skipped"]' : '["success","skipped"]' }, 1],
      [{ FILTER_RESULT: 'success', [runFlagVar]: 'true', [resultVar]: 'failure', ...okExtra, NEEDS_RESULTS: extraResultVar ? '["success","success","failure"]' : '["success","failure"]' }, 1],
      [{ FILTER_RESULT: 'success', [runFlagVar]: 'true', [resultVar]: 'cancelled', ...okExtra, NEEDS_RESULTS: extraResultVar ? '["success","success","cancelled"]' : '["success","cancelled"]' }, 1],
      [{ FILTER_RESULT: 'success', [runFlagVar]: 'false', [resultVar]: 'cancelled', ...skipExtra, NEEDS_RESULTS: extraResultVar ? '["success","skipped","cancelled"]' : '["success","cancelled"]' }, 1],
      [{ FILTER_RESULT: 'cancelled', [runFlagVar]: 'false', [resultVar]: 'skipped', ...skipExtra, NEEDS_RESULTS: extraResultVar ? '["cancelled","skipped","skipped"]' : '["cancelled","skipped"]' }, 1],
      [{ FILTER_RESULT: 'failure', [runFlagVar]: 'false', [resultVar]: 'skipped', ...skipExtra, NEEDS_RESULTS: extraResultVar ? '["failure","skipped","skipped"]' : '["failure","skipped"]' }, 1],
      ...(extraResultVar ? [
        // 纯 Node 非渲染后端 PR：docs_or_site_only=false 且 run_render=false，unit-node24 通过且 render 跳过时放行；unit-node24 跳过/失败/取消必拒
        [{ FILTER_RESULT: 'success', DOCS_OR_SITE_ONLY: 'false', [runFlagVar]: 'false', [resultVar]: 'skipped', [extraResultVar]: 'success', NEEDS_RESULTS: '["success","success","skipped"]' }, 0],
        [{ FILTER_RESULT: 'success', IS_DRAFT: 'true', DOCS_OR_SITE_ONLY: 'false', [runFlagVar]: 'false', [resultVar]: 'skipped', [extraResultVar]: 'success', NEEDS_RESULTS: '["success","success","skipped"]' }, 0],
        [{ FILTER_RESULT: 'success', IS_DRAFT: 'true', DOCS_OR_SITE_ONLY: 'false', [runFlagVar]: 'true', [resultVar]: 'skipped', [extraResultVar]: 'failure', NEEDS_RESULTS: '["success","failure","skipped"]' }, 1],
        [{ FILTER_RESULT: 'success', DOCS_OR_SITE_ONLY: 'false', [runFlagVar]: 'false', [resultVar]: 'skipped', [extraResultVar]: 'skipped', NEEDS_RESULTS: '["success","skipped","skipped"]' }, 1],
        [{ FILTER_RESULT: 'success', DOCS_OR_SITE_ONLY: '', [runFlagVar]: 'false', [resultVar]: 'skipped', [extraResultVar]: 'skipped', NEEDS_RESULTS: '["success","skipped","skipped"]' }, 1],
        [{ FILTER_RESULT: 'success', DOCS_OR_SITE_ONLY: 'false', [runFlagVar]: 'false', [resultVar]: 'skipped', [extraResultVar]: 'failure', NEEDS_RESULTS: '["success","failure","skipped"]' }, 1],
        [{ FILTER_RESULT: 'success', DOCS_OR_SITE_ONLY: 'false', [runFlagVar]: 'true', [resultVar]: 'success', [extraResultVar]: 'failure', NEEDS_RESULTS: '["success","failure","success"]' }, 1],
        [{ FILTER_RESULT: 'success', DOCS_OR_SITE_ONLY: 'false', [runFlagVar]: 'true', [resultVar]: 'success', [extraResultVar]: 'cancelled', NEEDS_RESULTS: '["success","cancelled","success"]' }, 1],
        [{ FILTER_RESULT: 'success', DOCS_OR_SITE_ONLY: 'false', [runFlagVar]: 'true', [resultVar]: 'success', [extraResultVar]: 'skipped', NEEDS_RESULTS: '["success","skipped","success"]' }, 1],
      ] : []),
    ];
    if (process.platform !== 'win32') {
      const cancelRun = spawnSync('bash', ['-c', cancelScript], { cwd: REPO, env: baseEnv, encoding: 'utf8' });
      assert.equal(cancelRun.status, 1, `${jobName} 取消兜底步骤必须以退出码 1 拒绝通过：${cancelRun.stdout} ${cancelRun.stderr}`);
      assert.match(cancelRun.stdout + cancelRun.stderr, /::error::/, `${jobName} 取消兜底步骤应输出 ::error:: 注解`);
      for (const [env, want] of cases) {
        const r = spawnSync('bash', ['-c', script], { cwd: REPO, env: { ...baseEnv, ...env }, encoding: 'utf8' });
        assert.equal(r.status, want, `${jobName} ${JSON.stringify(env)}：${r.stdout} ${r.stderr}`);
        if (want === 0 && env[runFlagVar] === 'false') {
          assert.match(r.stdout, /跳过/, `${jobName} 按路径过滤跳过放行时应清晰打印跳过原因`);
        }
        if (want === 1 && env.IS_DRAFT === 'true' && env[runFlagVar] === 'true' && env[resultVar] === 'skipped' && (!extraResultVar || env[extraResultVar] === 'success')) {
          assert.match(r.stdout + r.stderr, /::error::Draft PR 快检模式已延后/, `${jobName} 被 Draft 延后时必须打印 ::error:: 拒绿说明`);
        }
      }
      // 矩阵各路真实 API 结论校验：
      // 1) 离线 JOBS_JSON_FILE 模式：零重试，即便 needs.<matrix>.result 报 success，只要任意一路为 cancelled / failure / skipped / 未完成 / 缺失，一律立即退出 1
      // 2) 实时 GITHUB_ACTIONS=true 模式：仅当全部报错均为 status 非 completed（且 conclusion 为空）且无任何硬失败或缺失腿时，最多只读轮询重试 5 次（总计 6 次）；任一硬失败立即退出 1，零重试
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `bm-gate-${jobName}-`));
      try {
        const writeJobs = (name, payload) => {
          const p = path.join(tmpDir, `${name}.json`);
          fs.writeFileSync(p, typeof payload === 'string' ? payload : JSON.stringify(payload));
          return p;
        };
        const allOk = expectedLegs.map((name, idx) => ({ id: idx + 1, run_attempt: 1, name, status: 'completed', conclusion: 'success' }));
        const selfRunning = { id: 999, run_attempt: 1, name: jobName, status: 'in_progress', conclusion: null };
        const legCases = [
          ['全部通过（含汇总门自身运行中）', [{ jobs: [...allOk, selfRunning] }], 0, {}],
          ['workflow_call 命名空间前缀全部通过', [{ jobs: [...expectedLegs.map((name, idx) => ({ id: idx + 1, run_attempt: 1, name: `ci / ${name}`, status: 'completed', conclusion: 'success' })), { id: 999, run_attempt: 1, name: `ci / ${jobName}`, status: 'in_progress', conclusion: null }] }], 0, {}],
          ['局部重跑（Re-run failed jobs）：attempt 1 首腿 cancelled、其余 success，attempt 2 仅重跑首腿 success → 通过', [{
            jobs: [
              ...allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'cancelled' } : j)),
              { id: 100, run_attempt: 2, name: expectedLegs[0], status: 'completed', conclusion: 'success' },
              { id: 101, run_attempt: 2, name: jobName, status: 'in_progress', conclusion: null },
            ],
          }], 0, { GITHUB_RUN_ATTEMPT: '2' }],
          ['workflow_call 局部重跑：attempt 1 末腿 failure，attempt 2 仅重跑末腿 success → 通过', [{
            jobs: [
              ...expectedLegs.map((name, idx) => ({ id: idx + 1, run_attempt: 1, name: `ci / ${name}`, status: 'completed', conclusion: idx === expectedLegs.length - 1 ? 'failure' : 'success' })),
              { id: 200, run_attempt: 2, name: `ci / ${expectedLegs[expectedLegs.length - 1]}`, status: 'completed', conclusion: 'success' },
            ],
          }], 0, { GITHUB_RUN_ATTEMPT: '2' }],
          ['局部重跑仍取消：attempt 1 首腿 failure，attempt 2 首腿 cancelled → 拒绝', [{
            jobs: [
              ...allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'failure' } : j)),
              { id: 100, run_attempt: 2, name: expectedLegs[0], status: 'completed', conclusion: 'cancelled' },
            ],
          }], 1, { GITHUB_RUN_ATTEMPT: '2' }],
          ['局部重跑仍失败：attempt 1 首腿 cancelled，attempt 2 首腿 failure → 拒绝', [{
            jobs: [
              ...allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'cancelled' } : j)),
              { id: 100, run_attempt: 2, name: expectedLegs[0], status: 'completed', conclusion: 'failure' },
            ],
          }], 1, { GITHUB_RUN_ATTEMPT: '2' }],
          ['最新 attempt 回退：attempt 1 全过，attempt 2 首腿 cancelled → 拒绝', [{
            jobs: [
              ...allOk,
              { id: 100, run_attempt: 2, name: expectedLegs[0], status: 'completed', conclusion: 'cancelled' },
            ],
          }], 1, { GITHUB_RUN_ATTEMPT: '2' }],
          ['attempt 1 门禁不采信未来 attempt 2 的结果 → 拒绝', [{
            jobs: [
              ...allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'cancelled' } : j)),
              { id: 100, run_attempt: 2, name: expectedLegs[0], status: 'completed', conclusion: 'success' },
            ],
          }], 1, { GITHUB_RUN_ATTEMPT: '1' }],
          ['矩阵任意一路 cancelled（即使上游汇总报 success）', [{ jobs: allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'cancelled' } : j)) }], 1, {}],
          ['workflow_call 矩阵一路 cancelled', [{ jobs: expectedLegs.map((name, idx) => ({ id: idx + 1, run_attempt: 1, name: `ci / ${name}`, status: 'completed', conclusion: idx === expectedLegs.length - 1 ? 'cancelled' : 'success' })) }], 1, {}],
          ['矩阵一路 failure', [{ jobs: allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'failure' } : j)) }], 1, {}],
          ['矩阵一路 timed_out', [{ jobs: allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'timed_out' } : j)) }], 1, {}],
          ['矩阵一路 action_required', [{ jobs: allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'action_required' } : j)) }], 1, {}],
          ['矩阵一路 skipped', [{ jobs: allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'skipped' } : j)) }], 1, {}],
          ['矩阵一路仍在执行（离线模式零重试直接拦截）', [{ jobs: allOk.map((j, idx) => (idx === 0 ? { ...j, status: 'in_progress', conclusion: null } : j)) }], 1, {}],
          ['缺少一路矩阵任务（未调度）', [{ jobs: allOk.slice(1) }], 1, {}],
          ['同前缀新增一路被取消', [{ jobs: [...allOk, { id: 500, run_attempt: 1, name: `${prefix} (extra-shard)`, status: 'completed', conclusion: 'cancelled' }] }], 1, {}],
          ['损坏 JSON（fail-closed）', '{bad-json', 1, {}],
        ];
        for (const [label, payload, want, extraEnv] of legCases) {
          const f = writeJobs(label.replace(/[^a-z0-9]/gi, '_'), payload);
          const r = spawnSync('bash', ['-c', script], {
            cwd: REPO,
            env: { ...baseEnv, FILTER_RESULT: 'success', [runFlagVar]: 'true', [resultVar]: 'success', JOBS_JSON_FILE: f, ...extraEnv },
            encoding: 'utf8',
          });
          assert.equal(r.status, want, `${jobName} [${label}]：${r.stdout} ${r.stderr}`);
        }
        if (extraResultVar) {
          // 纯 Node 非渲染后端 PR：render 跳过后，smoke-render 仍经 gate-legs 校验 unit-node24 且拦截任意异常的 render (*) 腿
          const backendBase = {
            ...baseEnv,
            FILTER_RESULT: 'success',
            DOCS_OR_SITE_ONLY: 'false',
            [runFlagVar]: 'false',
            [resultVar]: 'skipped',
            [extraResultVar]: 'success',
            NEEDS_RESULTS: '["success","success","skipped"]',
          };
          const [unitA, unitB, unitC] = allOk.slice(0, 3);
          for (const [tag, payload, want] of [
            ['backend-unit24-ok', [{ jobs: [unitA, unitB, unitC, selfRunning] }], 0],
            ['backend-unit24-missing-a', [{ jobs: [unitB, unitC, selfRunning] }], 1],
            ['backend-unit24-missing-b', [{ jobs: [unitA, unitC, selfRunning] }], 1],
            ['backend-unit24-missing-c', [{ jobs: [unitA, unitB, selfRunning] }], 1],
            ['backend-unit24-skipped', [{ jobs: [unitA, { ...unitB, conclusion: 'skipped' }, unitC, selfRunning] }], 1],
            ['backend-unit24-cancelled', [{ jobs: [{ ...unitA, conclusion: 'cancelled' }, unitB, unitC, selfRunning] }], 1],
            ['backend-stray-render-cancelled', [{ jobs: [unitA, unitB, unitC, { id: 4, run_attempt: 1, name: 'render (smoke)', status: 'completed', conclusion: 'cancelled' }, selfRunning] }], 1],
          ]) {
            const f = writeJobs(tag, payload);
            const r = spawnSync('bash', ['-c', script], { cwd: REPO, env: { ...backendBase, JOBS_JSON_FILE: f }, encoding: 'utf8' });
            assert.equal(r.status, want, `${jobName} [${tag}]：${r.stdout} ${r.stderr}`);
          }
        }

        // 实时 GITHUB_ACTIONS=true 轮询测试：注入模拟 gh CLI，精确断言返回码与实际轮询次数
        const mockBin = path.join(tmpDir, 'mock-bin');
        fs.mkdirSync(mockBin, { recursive: true });
        fs.writeFileSync(path.join(mockBin, 'gh'), `#!/bin/sh
set -eu
count=0
if [ -f "$MOCK_GH_COUNT_FILE" ]; then
  count=$(cat "$MOCK_GH_COUNT_FILE")
fi
count=$((count + 1))
printf '%s' "$count" > "$MOCK_GH_COUNT_FILE"
if [ -n "\${MOCK_GH_FAIL_UNTIL:-}" ] && [ "$count" -le "$MOCK_GH_FAIL_UNTIL" ]; then
  echo "\${MOCK_GH_FAIL_MSG:-}" >&2
  exit 1
fi
if [ -n "\${MOCK_GH_FAIL_EXIT:-}" ]; then
  echo "mock gh api error" >&2
  exit "$MOCK_GH_FAIL_EXIT"
fi
if [ -f "$MOCK_GH_SEQ_DIR/$count.json" ]; then
  cat "$MOCK_GH_SEQ_DIR/$count.json"
else
  cat "$MOCK_GH_SEQ_DIR/last.json"
fi
`, { mode: 0o755 });

        const runLivePoll = (name, responses, extraEnv = {}) => {
          const seqDir = path.join(tmpDir, `poll-${name}`);
          fs.mkdirSync(seqDir, { recursive: true });
          const countFile = path.join(seqDir, 'count.txt');
          responses.forEach((payload, i) => {
            const content = typeof payload === 'string' ? payload : JSON.stringify(payload);
            fs.writeFileSync(path.join(seqDir, `${i + 1}.json`), content);
          });
          const lastPayload = responses[responses.length - 1];
          fs.writeFileSync(path.join(seqDir, 'last.json'), typeof lastPayload === 'string' ? lastPayload : JSON.stringify(lastPayload));
          const r = spawnSync('bash', ['-c', script], {
            cwd: REPO,
            env: {
              ...baseEnv,
              PATH: `${mockBin}:${process.env.PATH || ''}`,
              GITHUB_ACTIONS: 'true',
              GITHUB_REPOSITORY: 'owner/repo',
              GITHUB_RUN_ID: '123456',
              GATE_POLL_INTERVAL_SEC: '0',
              FILTER_RESULT: 'success',
              [runFlagVar]: 'true',
              [resultVar]: 'success',
              JOBS_JSON_FILE: '',
              MOCK_GH_COUNT_FILE: countFile,
              MOCK_GH_SEQ_DIR: seqDir,
              ...extraEnv,
            },
            encoding: 'utf8',
          });
          const calls = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8').trim()) : 0;
          return { ...r, calls };
        };

        const oneInProgress = [{ jobs: [...allOk.map((j, idx) => (idx === 0 ? { ...j, status: 'in_progress', conclusion: null } : j)), selfRunning] }];
        const oneQueued = [{ jobs: [...allOk.map((j, idx) => (idx === 0 ? { ...j, status: 'queued', conclusion: null } : j)), selfRunning] }];
        const allDone = [{ jobs: [...allOk, selfRunning] }];
        const oneCancelled = [{ jobs: [...allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'cancelled' } : j)), selfRunning] }];
        const oneFailure = [{ jobs: [...allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'failure' } : j)), selfRunning] }];
        const oneTimedOut = [{ jobs: [...allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'timed_out' } : j)), selfRunning] }];
        const oneActionReq = [{ jobs: [...allOk.map((j, idx) => (idx === 0 ? { ...j, conclusion: 'action_required' } : j)), selfRunning] }];
        const mixedPendingAndCancelled = [{
          jobs: [
            ...allOk.map((j, idx) => {
              if (idx === 0) return { ...j, status: 'in_progress', conclusion: null };
              if (idx === 1) return { ...j, status: 'completed', conclusion: 'cancelled' };
              return j;
            }),
            selfRunning,
          ],
        }];
        const missingOneLeg = [{ jobs: [...allOk.slice(1), selfRunning] }];

        // ② 模拟 in_progress → completed/success 在第 2 次轮询通过
        const rPoll2 = runLivePoll('in-progress-to-ok', [oneInProgress, allDone]);
        assert.equal(rPoll2.status, 0, `${jobName} [in_progress → completed/success]：${rPoll2.stdout} ${rPoll2.stderr}`);
        assert.equal(rPoll2.calls, 2, `${jobName} 应在 2 次轮询内通过`);
        assert.doesNotMatch(rPoll2.stderr, /::error::/, `${jobName} 中间态轮询通过时不得输出误报 ::error::`);

        // queued → in_progress → completed/success 在第 3 次轮询通过
        const rPoll3 = runLivePoll('queued-to-ok', [oneQueued, oneInProgress, allDone]);
        assert.equal(rPoll3.status, 0, `${jobName} [queued → in_progress → completed/success]：${rPoll3.stdout} ${rPoll3.stderr}`);
        assert.equal(rPoll3.calls, 3, `${jobName} 应在 3 次轮询内通过`);

        // ③ 模拟 completed/cancelled、completed/failure、completed/timed_out、completed/action_required、混合硬失败、缺腿均在第 1 次立即退出 1（零重试）
        for (const [tag, payload] of [
          ['completed-cancelled', oneCancelled],
          ['completed-failure', oneFailure],
          ['completed-timed-out', oneTimedOut],
          ['completed-action-required', oneActionReq],
          // 混合态要至少两片才成立（一片 in_progress + 另一片 cancelled）；单片门（rust-gate）由下面的持续 in_progress 用例覆盖
          ...(expectedLegs.length > 1 ? [['mixed-pending-cancelled', mixedPendingAndCancelled]] : []),
          ['missing-leg', missingOneLeg],
        ]) {
          const rFail = runLivePoll(tag, [payload, allDone]);
          assert.equal(rFail.status, 1, `${jobName} [${tag}] 必须立即退出 1：${rFail.stdout} ${rFail.stderr}`);
          assert.equal(rFail.calls, 1, `${jobName} [${tag}] 禁止重试，应仅调用 1 次 API`);
          assert.match(rFail.stderr, /::error::/, `${jobName} [${tag}] 应输出 ::error::`);
        }

        // 持续处于 in_progress 直到耗尽 5 次重试（共 6 次查询）→ 最终退出 1 并输出 ::error::
        const rExhaust = runLivePoll('exhaust-pending', [oneInProgress]);
        assert.equal(rExhaust.status, 1, `${jobName} [持续 in_progress 超限] 必须退出 1：${rExhaust.stdout} ${rExhaust.stderr}`);
        assert.equal(rExhaust.calls, 6, `${jobName} 默认最多重试 5 次（共 6 次 API 查询）`);
        assert.match(rExhaust.stderr, /::error::/, `${jobName} 耗尽重试后应输出 ::error::`);

        // 接口故障（5xx、限流 429、网络错误）有上限地重试；4xx 与认不出的错误不重试
        const flaky = { GATE_API_BACKOFF_SEC: '0' };
        for (const [tag, msg] of [['502', 'gh: Bad Gateway (HTTP 502)'], ['429', 'gh: API rate limit exceeded (HTTP 429)'], ['net', 'Get "https://api.github.com/": dial tcp: i/o timeout']]) {
          const r1 = runLivePoll(`api-${tag}-then-ok`, [allDone], { ...flaky, MOCK_GH_FAIL_UNTIL: '2', MOCK_GH_FAIL_MSG: msg });
          assert.equal(r1.status, 0, `${jobName} [接口先 ${tag} 后成功] 必须通过：${r1.stdout} ${r1.stderr}`);
          assert.equal(r1.calls, 3, `${jobName} [接口先 ${tag} 后成功] 应在第 3 次查询通过`);
        }
        const r502 = runLivePoll('api-502-forever', [allDone], { ...flaky, MOCK_GH_FAIL_UNTIL: '99', MOCK_GH_FAIL_MSG: 'gh: Bad Gateway (HTTP 502)' });
        assert.equal(r502.status, 0, `${jobName} [接口一直 502] 退回 needs 结果通过（调用方已核对 needs 全 success）：${r502.stdout} ${r502.stderr}`);
        assert.equal(r502.calls, 4, `${jobName} [接口一直 502] 首次加 3 次重试，共 4 次查询`);
        assert.match(r502.stderr, /::warning::GitHub 接口不可用.*已按 needs 结果判定/, `${jobName} [接口一直 502] 要打 warning 注解写明接口不可用`);
        assert.doesNotMatch(r502.stderr, /::error::/, `${jobName} [接口一直 502] 不得变红`);
        // 退回 needs 结果的前提：needs 不是 success 时脚本在调用共用脚本之前就失败，接口不可用救不了它
        const rNeedsBad = runLivePoll('api-502-needs-failure', [allDone], { ...flaky, MOCK_GH_FAIL_UNTIL: '99', MOCK_GH_FAIL_MSG: 'gh: Bad Gateway (HTTP 502)', [resultVar]: 'failure', NEEDS_RESULTS: '["success","failure"]' });
        assert.equal(rNeedsBad.status, 1, `${jobName} [接口 502 且 needs 有失败] 必须失败`);
        assert.equal(rNeedsBad.calls, 0, `${jobName} [接口 502 且 needs 有失败] 不应走到接口查询`);
        // 接口正常返回却查出失败，照旧拒绝
        const r408 = runLivePoll('api-408', [allDone], { ...flaky, MOCK_GH_FAIL_UNTIL: '99', MOCK_GH_FAIL_MSG: 'gh: request timed out (HTTP 408)' });
        assert.equal(r408.calls, 1, `${jobName} [HTTP 408] 有明确的 4xx 状态，不得因含 timed out 字样而重试`);
        const r403 = runLivePoll('api-403', [allDone], { ...flaky, MOCK_GH_FAIL_UNTIL: '99', MOCK_GH_FAIL_MSG: 'gh: Resource not accessible by integration (HTTP 403)' });
        assert.equal(r403.status, 1, `${jobName} [403] 必须失败`);
        assert.equal(r403.calls, 1, `${jobName} [403] 不得重试`);
        assert.doesNotMatch(r403.stderr, /GitHub 接口问题/, `${jobName} [403] 不是接口故障，不能报成接口问题`);

        // gh api 自身返回非零退出码 → 立即退出 1，零重试
        const rGhErr = runLivePoll('gh-api-error', [allDone], { MOCK_GH_FAIL_EXIT: '1' });
        assert.equal(rGhErr.status, 1, `${jobName} [gh api 报错] 必须退出 1`);
        assert.equal(rGhErr.calls, 1, `${jobName} [gh api 报错] 禁止重试`);
        assert.match(rGhErr.stdout + rGhErr.stderr, /::error::/, `${jobName} [gh api 报错] 应输出 ::error::`);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }
  // 红了就是红：任何 job 都不许 continue-on-error（含 windows-paths、env-smoke，它们转绿后已去掉吞红）
  assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), /continue-on-error/, 'ci.yml 里不许有 continue-on-error 吞红');
  for (const [k, v] of Object.entries(jobs)) assert.match(v, /timeout-minutes:\s*\d+/, `${k} 没有 timeout-minutes`);
  assert.match(text, /^permissions:\n {2}contents: read$/m);
  // Node 24 + Linux 全量由 unit-node24 与 render (tests-*) 合起来覆盖，unit 只留没有浏览器与 FFmpeg 的 Node 22
  assert.match(jobs['unit-matrix'], /node-version: '22'/);
  for (const k of ['unit-matrix', 'unit-node24', 'windows-paths-matrix']) assert.match(jobs[k], /node tools\/run-tests\.mjs --parallel /, `${k} 要用 --parallel 让 Python 组与 Node 组同时跑`);
  assert.match(jobs['unit-matrix'], /python-version: '3\.12'/);
  assert.match(jobs.render, /BEIMING_ANGLE: swiftshader/);
  assert.match(jobs.render, /sha256sum -c/);
  assert.match(jobs['windows-paths-matrix'], /shell: pwsh/);
  assert.match(jobs['windows-paths-matrix'], /notmatch '\\\\Git\\\\\(usr\\\\\)\?bin/);
  assert.match(text, /workflow_call:/);
});

const GOLDEN_RUN = 'node tests/ci/smoke-render.mjs --only golden --golden-jobs 2 --out out/ci/golden --timeout 1200 --report out/ci/golden/report.json';

function smokePhases(run) {
  if (!run?.includes('smoke-render.mjs')) return [];
  const command = run.replaceAll(/\\\r?\n/g, '').replaceAll(/['"]/g, '');
  return [...command.matchAll(/--only(?:\s+|=)([\w,-]+)/g)].flatMap(([, list]) => list.split(',').filter(Boolean));
}

function renderRuns(text) {
  const { jobs } = parseYaml(text);
  const goldenSteps = Object.values(jobs).flatMap(job => job.steps ?? []).filter(step => smokePhases(step.run).includes('golden'));
  assert.equal(goldenSteps.length, 1, 'ci.yml 必须恰有一个 --only golden 步骤');
  const [golden] = goldenSteps;
  assert.ok(jobs.render.steps.includes(golden), 'golden 步骤必须属于 render');
  assert.equal(golden.if, "matrix.part == 'golden'", 'golden 步骤条件必须只匹配 golden 分片');
  assert.equal(golden.run, GOLDEN_RUN, 'golden 完整命令必须以 2 路并发、1200 秒时限执行一次，不得覆盖帧时限或重试');
  const smoke = jobs.render.steps.find(step => step.if === "matrix.part == 'smoke'" && step.run?.includes('smoke-render.mjs'));
  return { golden: golden.run, smoke: smoke?.run };
}

// 主干核心渲染链路的实渲活检分两层，两层都不许静默跳过（两层混在一个 *.test.mjs 里，曾让不装 FFmpeg 的两路分片整片红）：
//   负样本单测是 *.test.mjs，全集不重不漏的守卫会让它在每个矩阵里跑，其中 unit-matrix（Node 22）与 windows-paths (tests-other) 不装 FFmpeg，所以它必须零依赖系统 ffmpeg/ffprobe；
//   真 FFmpeg 端到端放在文件名不带 .test 的 tests/qa/live-render-biopsy.live.mjs，只在装 FFmpeg 的 render (tests-rest-b) 显式执行。
// 负样本单测的路径不写成字符串字面量（字面量会被 tia-graph 记成 ci 域读了 tools 域的测试），按发现结果取。
test('实渲真图活检分层：负样本单测在只剩 node 的 PATH 下全过且零跳过；真 FFmpeg 端到端只在装 FFmpeg 的 render (tests-rest-b) 硬跑，退出码不被吞、TAP 判零跳过', { timeout: 120000 }, () => {
  const liveRel = 'tests/qa/live-render-biopsy.live.mjs';
  const found = listSuites([]).flatMap(s => s.files).filter(file => /live-render-biopsy\.test\.mjs$/.test(file));
  assert.equal(found.length, 1, `应恰好发现一个活检负样本单测，实际 ${found.length}`);
  const unitRel = found[0];
  const stripComments = rel => read(rel).replace(/^\s*\/\/.*$/gm, '');
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });

  // 1) live 文件不得被当成普通单测发现，否则会跑进不装 FFmpeg 的分片
  assert.doesNotMatch(liveRel, /\.test\.(mjs|js|cjs)$/, '文件名带 .test 就会被 run-tests 发现');
  assert.ok(!listSuites([]).some(s => s.files.includes(liveRel)), `${liveRel} 不得被 run-tests 发现`);

  // 2) 两个文件都不写 skip；负样本单测不得再直接拉起系统 ffmpeg/ffprobe
  for (const rel of [unitRel, liveRel]) {
    assert.doesNotMatch(stripComments(rel), /\bskip\s*[:=]|\b(?:t|ctx|context)\.skip\s*\(/, `${rel} 不得出现 skip 选项或 t.skip()：缺 FFmpeg 只能是断言失败`);
  }
  assert.doesNotMatch(stripComments(unitRel), /spawn(?:Sync)?\s*\(\s*['"`](?:ffmpeg|ffprobe)['"`]/, `${unitRel} 不得直接拉起系统 ffmpeg/ffprobe`);
  // live 文件每条用例第一行先核对系统 ffmpeg/ffprobe（现调，不缓存成模块级常量）
  const liveCode = stripComments(liveRel);
  const entries = [...liveCode.matchAll(/^test\([^\n]*\n/gm)];
  assert.ok(entries.length >= 5, `${liveRel} 用例数不应少于 5，实际 ${entries.length}`);
  for (const m of entries) {
    assert.match(liveCode.slice(m.index + m[0].length), /^[^\n]*\brequireMediaTools\(/, `${m[0]}：第一行必须先核对系统 ffmpeg/ffprobe`);
  }

  // 3) render (tests-rest-b) 显式硬跑；不装 FFmpeg 的任务里不得出现 live 文件
  const steps = parsed.jobs.render.steps;
  const biopsy = steps.find(s => s.name?.startsWith('实渲真图业务活检'));
  assert.ok(biopsy, 'render 任务须有实渲真图业务活检步骤');
  assert.equal(biopsy.if, "matrix.part == 'tests-rest-b'", '只在跑 tools 域单测的 tests-rest-b 片执行');
  assert.match(biopsy.run, /^set -euo pipefail\nnpm run ci:biopsy\n/, 'ci:biopsy 失败须直接失败');
  assert.match(biopsy.run, /node --test[^\n]*\\\n {2}--test-reporter=tap[^\n]*\\\n {2}tests\/qa\/live-render-biopsy\.live\.mjs \|\| code=\$\?\n/, 'live 用例须写出 TAP，退出码先记下');
  assert.match(biopsy.run, /\nnode tests\/ci\/blender-skips\.mjs "\$RUNNER_TEMP\/biopsy\.tap"\nexit "\$code"\n?$/, '须读回 TAP 判零跳过后原样返回用例退出码');
  assert.doesNotMatch(biopsy.run, /continue-on-error|\|\| true|\bgrep\b/, '不得吞失败，也不得用 grep 判跳过');
  const npmCi = steps.findIndex(s => /^npm ci$/m.test(s.run ?? ''));
  const ffmpeg = steps.findIndex(s => s.name === '安装 FFmpeg（静态构建，校验 sha256）');
  const at = steps.indexOf(biopsy);
  assert.ok(npmCi >= 0 && ffmpeg > npmCi && at > ffmpeg, '须在装好 Node 依赖与 FFmpeg 之后执行');
  for (const job of ['unit-matrix', 'unit-node24', 'check', 'windows-paths-matrix']) {
    assert.ok(!JSON.stringify(parsed.jobs[job]).includes('live-render-biopsy'), `${job} 不装（或不保证）FFmpeg，不得跑真 FFmpeg 活检`);
  }

  // 4) 分流：只改活检脚本、live 文件、负样本单测，或连带本工作流时，render 必跑 tests-rest-b（前两者是 tests/ 下的非测试文件，一律全量）
  for (const changed of [[liveRel], ['tests/qa/live-render-biopsy.mjs'], [unitRel], [liveRel, 'tests/qa/live-render-biopsy.mjs', unitRel, '.github/workflows/ci.yml']]) {
    assert.ok(classifyCiPaths(changed).plan.render.some(l => l.part === 'tests-rest-b'), `改动 ${changed.join('、')} 时 render 必须跑 tests-rest-b`);
  }
  // 负样本单测确实会被排进不装 FFmpeg 的两路，这就是它必须零依赖的原因
  const unitPlan = classifyCiPaths([unitRel]).plan;
  assert.ok(unitPlan.unit.some(l => l.part === 'tests-rest-b') && unitPlan.windows.some(l => l.part === 'tests-other'), '负样本单测应落在 unit (tests-rest-b) 与 windows-paths (tests-other)');

  // 5) 行为守卫：PATH 剥到只剩 node 自己（等价于不装 FFmpeg 的分片）实跑负样本单测，必须全过且零跳过
  //    NODE_TEST_CONTEXT 是本进程所在的 node --test 注入的：带着它起子 node --test 会被当成上报子进程，不输出 TAP 汇总行
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path' || key.startsWith('NODE_TEST_')) delete env[key];
  delete env.FFMPEG;
  delete env.FFPROBE;
  env.PATH = path.dirname(process.execPath);
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path.join(REPO, unitRel)], { env, encoding: 'utf8', timeout: 90000, windowsHide: true });
  const tap = `${r.stdout}${r.stderr}`;
  assert.ifError(r.error);
  assert.equal(r.status, 0, tap.slice(-4000));
  const count = key => Number(new RegExp(`^# ${key} (\\d+)\\r?$`, 'm').exec(tap)?.[1] ?? NaN);
  assert.ok(count('tests') >= 12, `负样本单测数不应少于 12，实际 ${count('tests')}`);
  assert.equal(count('fail'), 0, tap.slice(-4000));
  assert.equal(count('skipped'), 0, tap.slice(-4000));
  assert.doesNotMatch(tap, /# SKIP/, 'TAP 里不得出现跳过指令');
});

test('renderRuns：golden 拒绝缩进续行、失败重试、跨 job 重复与禁用条件', () => {
  const valid = `jobs:
  render:
    steps:
      - if: matrix.part == 'golden'
        run: ${GOLDEN_RUN}`;
  assert.equal(renderRuns(valid).golden, GOLDEN_RUN);
  assert.throws(() => renderRuns(`${valid}
          || ${GOLDEN_RUN}`), /golden 完整命令/);
  assert.throws(() => renderRuns(`${valid}
      - if: failure()
        run: ${GOLDEN_RUN}`), /恰有一个 --only golden/);
  assert.throws(() => renderRuns(`${valid}
  other:
    steps:
      - run: |
          node tests/ci/smoke-render.mjs --only 'golden'`), /恰有一个 --only golden/);
  assert.throws(() => renderRuns(valid.replace("'golden'", "'golden' && false")), /golden 步骤条件/);
});

function assertUnitNode24Steps(unit24) {
  assert.ok(unit24 && typeof unit24 === 'object', 'ci.yml 缺少 unit-node24 job');
  assert.equal(unit24.name, '${{ matrix.part }}', 'unit-node24 名称必须透传 matrix.part');
  assert.equal(unit24.strategy?.['fail-fast'], false, 'unit-node24 必须设置 fail-fast: false');
  assert.equal(
    unit24.strategy?.matrix?.include,
    "${{ fromJSON(needs.filter.outputs.plan || '{}').unit24 }}",
    'unit-node24 矩阵必须来自 filter.outputs.plan.unit24',
  );
  const steps = unit24.steps ?? [];
  const runTestsSteps = steps.filter(s => typeof s.run === 'string' && s.run.includes('tools/run-tests.mjs'));
  const shardSteps = steps.filter(s => typeof s.run === 'string' && s.run.includes('tests/ci/shard-tests.mjs'));
  assert.equal(runTestsSteps.length, 1, 'unit-node24 必须恰有一步 tools/run-tests.mjs');
  assert.equal(shardSteps.length, 1, 'unit-node24 必须恰有一步 tests/ci/shard-tests.mjs');

  const [runStep] = runTestsSteps;
  const [shardStep] = shardSteps;
  assert.equal(runStep.if, '!matrix.shard', 'unit-node24 非分片步骤必须以 !matrix.shard 与分片步骤严格互斥');
  assert.equal(shardStep.if, 'matrix.shard', 'unit-node24 分片步骤必须以 matrix.shard 门控');
  assert.equal(runStep.env?.BEIMING_PY, '${{ steps.venv.outputs.python-path }}', 'unit-node24 非分片步骤必须注入验真后的 BEIMING_PY');
  assert.equal(shardStep.env?.BEIMING_PY, '${{ steps.venv.outputs.python-path }}', 'unit-node24 分片步骤必须注入验真后的 BEIMING_PY');
  assert.equal(shardStep.env?.SHARD, '${{ matrix.shard }}', 'unit-node24 分片步骤 env.SHARD 必须透传 matrix.shard，严禁硬编码');
  assert.equal(shardStep.env?.SHARD_DOMAIN, '${{ matrix.shard_domain }}', 'unit-node24 分片步骤 env.SHARD_DOMAIN 必须透传 matrix.shard_domain，严禁硬编码');

  const norm = s => String(s ?? '').trim().replace(/\s+/g, ' ');
  assert.equal(
    norm(runStep.run),
    'node tools/run-tests.mjs --parallel --timeout 900 --require python ${{ matrix.tests_args }} --report out/ci/${{ matrix.part }}.json',
    'unit-node24 非分片命令必须透传 matrix.tests_args 与 matrix.part',
  );
  assert.equal(
    norm(shardStep.run),
    'node tests/ci/shard-tests.mjs --domain "$SHARD_DOMAIN" --part "$SHARD" --timeout 900 --require python --report out/ci/${{ matrix.part }}.json',
    'unit-node24 分片命令必须透传 "$SHARD_DOMAIN" / "$SHARD" / matrix.part 且不得携带 --windows 或硬编码分片',
  );

  const upload = steps.find(s => String(s.uses ?? '').startsWith('actions/upload-artifact@'));
  assert.ok(upload, 'unit-node24 必须上传测试报告产物');
  assert.equal(upload.with?.name, '${{ matrix.part }}', 'unit-node24 产物名必须按 matrix.part 隔离');
}

test('assertUnitNode24Steps：拦截 unit-node24 硬编码 SHARD/SHARD_DOMAIN、缺失互斥 if、重复步骤与误传 --windows', () => {
  const realJob = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true }).jobs['unit-node24'];
  assertUnitNode24Steps(realJob);

  const clone = () => structuredClone(realJob);
  // 1) 硬编码 env.SHARD
  {
    const j = clone();
    j.steps.find(s => s.run?.includes('shard-tests.mjs')).env.SHARD = 'a';
    assert.throws(() => assertUnitNode24Steps(j), /SHARD/);
  }
  // 2) 命令行硬编码 --part a（绕过 $SHARD）
  {
    const j = clone();
    const s = j.steps.find(x => x.run?.includes('shard-tests.mjs'));
    s.run = s.run.replace('--part "$SHARD"', '--part a');
    assert.throws(() => assertUnitNode24Steps(j), /分片命令/);
  }
  // 3) 命令行硬编码 --domain ci（绕过 $SHARD_DOMAIN）
  {
    const j = clone();
    const s = j.steps.find(x => x.run?.includes('shard-tests.mjs'));
    s.run = s.run.replace('--domain "$SHARD_DOMAIN"', '--domain ci');
    assert.throws(() => assertUnitNode24Steps(j), /分片命令/);
  }
  // 4) 缺失或放宽互斥 if
  {
    const j = clone();
    delete j.steps.find(x => x.run?.includes('run-tests.mjs')).if;
    assert.throws(() => assertUnitNode24Steps(j), /互斥/);
  }
  // 5) 误加 --windows
  {
    const j = clone();
    const s = j.steps.find(x => x.run?.includes('shard-tests.mjs'));
    s.run = s.run.replace('shard-tests.mjs', 'shard-tests.mjs --windows');
    assert.throws(() => assertUnitNode24Steps(j), /--windows/);
  }
  // 6) 缺失 SHARD_DOMAIN
  {
    const j = clone();
    delete j.steps.find(x => x.run?.includes('shard-tests.mjs')).env.SHARD_DOMAIN;
    assert.throws(() => assertUnitNode24Steps(j), /SHARD_DOMAIN/);
  }
});

test('ci.yml：unit-node24 与 render 的各路、golden 和 smoke 并行且互不拖累（LPT 耗时降序置顶）；smoke-render 汇总各路，release.yml 要的产物名只由 smoke 一路上传', () => {
  const text = read('.github/workflows/ci.yml');
  const parsed = parseYaml(text, { strict: true, uniqueKeys: true });
  assertUnitNode24Steps(parsed.jobs['unit-node24']);
  const jobs = jobsOf(text);
  const renderLegs = FULL.render;
  assert.equal(renderLegs.length, 12, 'render 全量 = golden + smoke + 10 路测试分片');
  assert.deepEqual(renderLegs.map(l => l.part), [
    'golden', 'smoke', 'tests-beiming-a', 'tests-engine-a', 'tests-engine-b', 'tests-render-env', 'tests-beiming-b', 'tests-beiming-c',
    'tests-rest-a', 'tests-rest-b', 'tests-audio-a', 'tests-audio-b',
  ], 'render 分片必须按实测耗时降序（LPT 置顶）排列并完成 tests-beiming 三分与 tests-rest 二分');
  // unit-node24 与 render 各 --only 分片（含 --extra-only 捎带域）的并集必须恰好等于 render (tests-rest-b) 的 --skip 集合，确保不漏域（新增的域自动落进 --skip 那一片）
  const unit24Only = FULL.unit24.flatMap(l => /^--only ([\w,-]+)$/.exec(l.tests_args)[1].split(','));
  const renderOnly = renderLegs.flatMap(l => {
    const tokens = (l.tests_args ?? '').split(/\s+/);
    return [
      ...(tokens[0] === '--only' ? tokens[1].split(',') : []),
      ...(l.extra_only ? l.extra_only.split(',') : []),
    ];
  });
  const onlyDomains = [...unit24Only, ...renderOnly].sort();
  const skipDomains = renderLegs.find(l => l.part === 'tests-rest-b').tests_args.slice(7).split(',').sort();
  assert.deepEqual([...new Set(onlyDomains)], skipDomains, 'unit-node24 与 render 各 --only 分片的并集必须等于 tests-rest-b 的 --skip 集合');
  assert.deepEqual(onlyDomains.filter((d, i) => onlyDomains.indexOf(d) !== i), ['audio', 'beiming', 'beiming', 'ci', 'engine'], '只有 audio、ci、engine（各两片）与 beiming（三片）域由多分片重复认领');
  assert.match(jobs.render, /fail-fast: false/, '一路红了另一路也要跑完');
  // 每个只属于某一路的步骤都要带 matrix.part 或 matrix.setup_browser 条件，避免无浏览器分片重复安装浏览器与字体
  const stepsOf = text => text.split(/\n {6}- /).slice(1).map(s => `- ${s}`);
  const steps = stepsOf(jobs.render);
  const find = re => steps.find(s => re.test(s));
  assert.match(find(/node tools\/run-tests\.mjs/), /if: startsWith\(matrix\.part, 'tests'\) && !matrix\.shard/, '按域跑的分片不带 shard；带 shard 的几片走分片执行器');
  // beiming / engine 域的 a / b 片：能力要求、时限、跳过清单与报告名和按域跑的分片一致，片名、域与能力要求从矩阵来；
  // tests-beiming-a 经 --extra-only 捎带全量 qa:node（原 tests-engine 的 qa 半区）
  const shardStep = find(/node tests\/ci\/shard-tests\.mjs/);
  assert.match(shardStep, /if: matrix\.shard\n/);
  assert.match(shardStep, /SHARD: \$\{\{ matrix\.shard \}\}/);
  assert.match(shardStep, /SHARD_DOMAIN: \$\{\{ matrix\.shard_domain \}\}/);
  assert.match(shardStep, /EXTRA_ONLY: \$\{\{ matrix\.extra_only \}\}/);
  assert.match(shardStep, /REQUIRE_CAPS: \$\{\{ matrix\.require_caps \}\}/);
  assert.match(shardStep, /args=\(--domain "\$SHARD_DOMAIN" --part "\$SHARD" --timeout 900 --require "\$REQUIRE_CAPS" --skip-grep "R35 墨线：宽线" --report "out\/ci\/render-\$\{\{ matrix\.part \}\}\.json"\)/);
  assert.match(shardStep, /if \[ -n "\$EXTRA_ONLY" \]; then args\+=\(--extra-only "\$EXTRA_ONLY"\); fi/);
  assert.match(shardStep, /node tests\/ci\/shard-tests\.mjs "\$\{args\[@\]\}"/);
  // 字体子集：跑 film / golden / style 等要用 wonderx 字体的测试片才生成（tests-beiming-a 捎带 qa，沿用原 tests-engine 的字体环境）
  for (const s of steps.filter(s => /node tools\/fonts\/subset\.mjs/.test(s))) assert.equal(s.match(/if: ([^\n]+)/)[1], "matrix.part == 'tests-rest-a' || matrix.part == 'tests-rest-b' || matrix.part == 'tests-render-env' || matrix.part == 'tests-engine-a' || matrix.part == 'tests-engine-b' || matrix.part == 'tests-beiming-a'");
  assert.match(find(/node tools\/run-tests\.mjs/), /--parallel --timeout 900 --require "\$REQUIRE_CAPS" \$TESTS_ARGS/);
  assert.match(find(/playwright-core install --with-deps chromium-headless-shell/), /if: matrix\.setup_browser\b/);
  assert.match(find(/node tools\/fonts\/fetch\.mjs/), /if: matrix\.setup_browser\b/);
  const { smoke, golden } = renderRuns(text);
  const smokeOnly = smokePhases(smoke);
  const goldenOnly = smokePhases(golden);
  assert.ok(smokeOnly.length > 0 && goldenOnly.length > 0, 'render (smoke) 与 render (golden) 须声明非空 --only 阶段列表');
  assert.equal(new Set(smokeOnly).size, smokeOnly.length, 'render (smoke) 的 --only 阶段不得重复');
  assert.equal(new Set(goldenOnly).size, goldenOnly.length, 'render (golden) 的 --only 阶段不得重复');
  assert.deepEqual(smokeOnly.filter(p => goldenOnly.includes(p)), [], 'render (smoke) 与 render (golden) 的 --only 阶段列表必须互斥');
  const expectedPhases = Array.isArray(SMOKE_PHASES) ? SMOKE_PHASES : Object.keys(SMOKE_PHASES);
  assert.deepEqual([...smokeOnly, ...goldenOnly].sort(), [...expectedPhases].sort(), 'render (smoke) 与 render (golden) 的 --only 并集必须严格等于 smoke-render.mjs 的 PHASES');
  assert.match(smoke, /--parallel 2\b/, 'render (smoke) 须启用 --parallel 2');
  assert.match(find(/name: smoke-render\n/), /matrix\.part == 'smoke'/, 'smoke-render 产物（release.yml 下载）只能由 smoke 一路上传，名字不能撞');
  assert.match(find(/name: render-golden\n/), /matrix\.part == 'golden'/, 'render-golden 报告只能由 golden 一路上传');
  assert.match(find(/name: golden-capture-linux-swiftshader/), /matrix\.part == 'golden'/, 'golden-capture 产物只能由 golden 一路上传');
  assert.match(find(/name: render-\$\{\{ matrix\.part \}\}\n/), /startsWith\(matrix\.part, 'tests'\)/, '各片测试报告各用自己的产物名，不撞');
  // apt 下载缓存：Chromium 的系统依赖不再每次走 Ubuntu 镜像
  assert.match(jobs.render, /Dir::Cache::archives "\/tmp\/beiming-apt"/);
  assert.match(jobs.render, /path: \/tmp\/beiming-apt\/\*\.deb/);
  // 汇总任务：沿用 smoke-render 这个检查名，上游失败时也要跑（否则会被跳过而不是变红）；纯文档/作品站跳过时需 filter 成功且 run_render=false 才放行
  assert.match(jobs['smoke-render'], /needs: \[filter, unit-node24, render\]/);
  assert.match(jobs['smoke-render'], /if: always\(\)/);
  assert.match(jobs['smoke-render'], /test "\$FILTER_RESULT" = success/);
  assert.match(jobs['smoke-render'], /test "\$UNIT_NODE24_RESULT" = success/);
  assert.match(jobs['smoke-render'], /test "\$RENDER_RESULT" = success/);
});

// render、unit-matrix、windows-paths-matrix 与五个纯轻量汇总门的运行器路由（默认关闭，仓库变量分别一键打开，render 支持 false / true / hybrid 三态）：filter 的 id: runner 步骤与它们的 runs-on 共用这几个常量，改 ci.yml 时一起改
const RENDER_RUNS_ON_EXPR = "needs.filter.outputs.use_isolated_render == 'true' && fromJSON('[\"self-hosted\",\"linux\",\"x64\",\"ci-isolated-cpu\"]') || (needs.filter.outputs.use_isolated_render == 'hybrid' && matrix.runs_on) || 'ubuntu-24.04'";
const WIN_RUNS_ON_EXPR = "fromJSON(needs.filter.outputs.windows_runs_on || '[\"windows-2025\"]')";
const LIGHT_RUNS_ON_EXPR = "fromJSON(needs.filter.outputs.light_runs_on || '[\"ubuntu-24.04\"]')";
const ISOLATED_LABELS = ['self-hosted', 'linux', 'x64', 'ci-isolated-cpu'];
const HOSTED_WIN_LABELS = ['windows-2025'];
const ISOLATED_WIN_LABELS = ['self-hosted', 'windows', 'x64', 'ci-isolated-win'];
const HOSTED_WIN_JSON = JSON.stringify(HOSTED_WIN_LABELS);
const ISOLATED_WIN_JSON = JSON.stringify(ISOLATED_WIN_LABELS);
const HOSTED_LIGHT_LABELS = ['ubuntu-24.04'];
const LIGHT_LABELS = ['self-hosted', 'linux', 'x64', 'ci-light-cpu'];
const HOSTED_LIGHT_JSON = JSON.stringify(HOSTED_LIGHT_LABELS);
const LIGHT_JSON = JSON.stringify(LIGHT_LABELS);
const LIGHT_GATE_JOBS = ['rust-gate', 'unit', 'smoke-render', 'env-smoke', 'windows-paths'];
const HOSTED_ONLY_IF = "matrix.setup_browser && runner.environment != 'self-hosted'";
const ISOLATED_ONLY_IF = "matrix.setup_browser && runner.environment == 'self-hosted'";
const RUNNER_STEP_ENV = {
  ENABLE_ISOLATED_CI_RUNNERS: '${{ vars.ENABLE_ISOLATED_CI_RUNNERS }}',
  ENABLE_ISOLATED_WIN_CI_RUNNERS: '${{ vars.ENABLE_ISOLATED_WIN_CI_RUNNERS }}',
  ENABLE_LIGHT_CI_RUNNER: '${{ vars.ENABLE_LIGHT_CI_RUNNER }}',
  EVENT_NAME: '${{ github.event_name }}',
  FROM_CALL: '${{ inputs.from_call }}',
  // 变量名避开平台保留的 GITHUB_REPOSITORY / GITHUB_REF：不遮蔽 runner 自带的默认变量
  REPO_FULL_NAME: '${{ github.repository }}',
  GIT_REF: '${{ github.ref }}',
  PR_HEAD_REPO: '${{ github.event.pull_request.head.repo.full_name }}',
  PR_AUTHOR_ASSOC: '${{ github.event.pull_request.author_association }}',
  PR_USER_TYPE: '${{ github.event.pull_request.user.type }}',
};
const PLAYWRIGHT_CACHE_KEY = "playwright-${{ runner.os }}-${{ runner.environment }}-${{ hashFiles('package-lock.json') }}";
// 取出 filter 里 id: runner 的步骤：纯内联 bash，且必须是第一步（判定要在任何检出之前做，不能依赖仓库脚本，也不让 PR 代码先执行），外部上下文先进 env
function runnerStepOf(parsed) {
  const steps = parsed.jobs.filter.steps;
  const found = steps.filter(s => s.id === 'runner');
  assert.equal(found.length, 1, 'filter 要恰有一个 id: runner 的运行器判定步骤');
  const index = steps.indexOf(found[0]);
  assert.equal(index, 0, 'id: runner 必须是 filter 的第一步：判定时工作区零检出，没有 PR 代码先执行过');
  assert.ok(steps.findIndex(s => String(s.uses).startsWith('actions/checkout@')) > index, 'checkout 必须排在 id: runner 之后');
  assert.ok(steps.findIndex(s => s.id === 'classify') > index, 'id: classify 必须排在 id: runner 之后');
  return found[0];
}

test('ci.yml：render、unit-matrix 与 windows-paths-matrix 的运行器路由默认关闭、可按各自仓库变量一键打开：filter 用不依赖检出的内联第一步给出 use_isolated_render / use_isolated_unit / windows_runs_on，runs-on 默认落回托管镜像，自托管分支无 sudo 与 --with-deps', () => {
  const text = read('.github/workflows/ci.yml'), jobs = jobsOf(text);
  const parsed = parseYaml(text, { strict: true, uniqueKeys: true });

  // filter：classify 步骤与时限不动，只追加 plan 与三个路由输出、排在最前的 runner 步骤；检出步骤不带条件（classify 要跑仓库脚本）
  assert.match(jobs.filter, /timeout-minutes: 5\b/);
  for (const k of ['docs_or_site_only', 'is_draft', 'plan', 'run_env_smoke', 'run_render', 'run_rust', 'run_windows']) {
    assert.equal(parsed.jobs.filter.outputs[k], `\${{ steps.classify.outputs.${k} }}`, `${k} 仍由 classify 给出`);
  }
  assert.deepEqual(Object.keys(parsed.jobs.filter.outputs).sort(), ['docs_or_site_only', 'is_draft', 'light_runs_on', 'plan', 'run_env_smoke', 'run_render', 'run_rust', 'run_windows', 'use_isolated_render', 'use_isolated_unit', 'windows_runs_on']);
  assert.match(jobs.filter, /use_isolated_render: \$\{\{ steps\.runner\.outputs\.use_isolated_render \}\}/);
  assert.match(jobs.filter, /use_isolated_unit: \$\{\{ steps\.runner\.outputs\.use_isolated_unit \}\}/);
  assert.match(jobs.filter, /windows_runs_on: \$\{\{ steps\.runner\.outputs\.windows_runs_on \}\}/);
  assert.match(jobs.filter, /light_runs_on: \$\{\{ steps\.runner\.outputs\.light_runs_on \}\}/);
  assert.equal(parsed.jobs.filter.steps.find(s => String(s.uses).startsWith('actions/checkout@')).if, undefined, 'filter 的检出不带条件：任何触发都要跑 classify');
  assert.match(jobs.filter, /\n {8}id: runner\n/);
  const runner = runnerStepOf(parsed);
  for (const k of ['ENABLE_ISOLATED_CI_RUNNERS', 'ENABLE_ISOLATED_WIN_CI_RUNNERS', 'ENABLE_LIGHT_CI_RUNNER', 'PR_HEAD_REPO', 'PR_AUTHOR_ASSOC', 'PR_USER_TYPE', 'GIT_REF', 'REPO_FULL_NAME']) assert.ok(k in runner.env, `runner 步骤的 env 缺 ${k}`);
  assert.equal(runner.if, undefined, 'runner 步骤不得带 if：每次触发都要给出路由，且排在任何检出之前');
  // 外部上下文只经 env 进脚本，十个键一个不多一个不少，且不占用平台保留的 GITHUB_* 变量名
  assert.deepEqual(runner.env, RUNNER_STEP_ENV);
  assert.doesNotMatch(Object.keys(runner.env).join(','), /\bGITHUB_/, 'runner 步骤的 env 变量名不得遮蔽平台保留的 GITHUB_*');
  // 不依赖检出：脚本里不碰 git、node 与仓库脚本
  assert.doesNotMatch(runner.run, /\b(?:git|node|npm)\b|tests\/ci\//);
  // fail-closed 骨架：默认 false / ["windows-2025"] / ["ubuntu-24.04"]；inputs.from_call 为空（直接触发）且三处可信来源之一才置 trusted=true，三个开关各自独立门控
  assert.match(runner.run, /^set -euo pipefail\ntrusted=false\n/);
  assert.match(runner.run, /if \[ -z "\$FROM_CALL" \]; then\n/);
  assert.match(runner.run, /if \[ "\$EVENT_NAME" = "workflow_dispatch" \]; then\n\s+trusted=true\n/);
  assert.match(runner.run, /elif \[ "\$EVENT_NAME" = "push" \] && \[ "\$GIT_REF" = "refs\/heads\/main" \]; then\n\s+trusted=true\n/);
  // PR：仓库非空且完全同名（拦 fork），作者类型只认 User（拦 Bot / Organization），作者关联只认 OWNER / MEMBER / COLLABORATOR；then 与 case 之间只许夹注释
  assert.match(runner.run, /elif \[ "\$EVENT_NAME" = "pull_request" \] && \[ -n "\$REPO_FULL_NAME" \] && \[ "\$PR_HEAD_REPO" = "\$REPO_FULL_NAME" \] && \[ "\$PR_USER_TYPE" = "User" \]; then\n(?:\s*#[^\n]*\n)*\s+case "\$PR_AUTHOR_ASSOC" in\n\s+OWNER\|MEMBER\|COLLABORATOR\) trusted=true ;;\n\s+esac\n\s+fi\n\s*fi\n/);
  assert.equal((runner.run.match(/\btrusted=true\b/g) || []).length, 3, '恰好三处可信来源放行：workflow_dispatch、push main、同仓维护者 PR');
  assert.match(runner.run, /use=false\nuse_unit=false\nif \[ "\$trusted" = "true" \]; then\n\s+if \[ "\$ENABLE_ISOLATED_CI_RUNNERS" = "true" \]; then\n\s+use=true\n\s+use_unit=true\n\s+elif \[ "\$ENABLE_ISOLATED_CI_RUNNERS" = "hybrid" \]; then\n\s+use=hybrid\n\s+fi\nfi\n/);
  assert.match(runner.run, /windows_runs_on='\["windows-2025"\]'\nif \[ "\$ENABLE_ISOLATED_WIN_CI_RUNNERS" = "true" \] && \[ "\$trusted" = "true" \]; then\n\s+windows_runs_on='\["self-hosted","windows","x64","ci-isolated-win"\]'\nfi\n/);
  assert.match(runner.run, /light_runs_on='\["ubuntu-24\.04"\]'\nif \[ "\$ENABLE_LIGHT_CI_RUNNER" = "true" \] && \[ "\$trusted" = "true" \]; then\n\s+light_runs_on='\["self-hosted","linux","x64","ci-light-cpu"\]'\nfi\n/);
  // 生产者只会写出精确的小写 false / hybrid / true（runs-on 的 == 不分大小写，靠这里保证不会有 TRUE / HYBRID 之类的大小写变体漏进路由）
  assert.deepEqual([...new Set([...runner.run.matchAll(/\buse=([A-Za-z]*)/g)].map(m => m[1]))].sort(), ['false', 'hybrid', 'true'], 'use 只能被赋成字面量 false / hybrid / true');
  assert.deepEqual([...new Set([...runner.run.matchAll(/\buse_unit=([A-Za-z]*)/g)].map(m => m[1]))].sort(), ['false', 'true'], 'use_unit 只能被赋成字面量 false / true');
  assert.match(runner.run, /echo "use_isolated_render=\$use" >> "\$GITHUB_OUTPUT"\n\s*echo "use_isolated_unit=\$use_unit" >> "\$GITHUB_OUTPUT"\n\s*echo "windows_runs_on=\$windows_runs_on" >> "\$GITHUB_OUTPUT"\n\s*echo "light_runs_on=\$light_runs_on" >> "\$GITHUB_OUTPUT"\n/, '四个路由输出一次写出');

  // render 与 windows-paths-matrix：runs-on 分别由 use_isolated_render + matrix.runs_on / windows_runs_on 决定；unit-matrix 固定托管 ubuntu-24.04（filter 保留 use_isolated_unit 输出兼容旧引用）
  const runsOn = parsed.jobs.render['runs-on'];
  assert.equal(runsOn, `\${{ ${RENDER_RUNS_ON_EXPR} }}`);
  assert.equal(parsed.jobs['unit-matrix']['runs-on'], 'ubuntu-24.04', 'unit-matrix 固定使用免费零排队的 GitHub 托管 ubuntu-24.04');
  assert.equal(parsed.jobs['windows-paths-matrix']['runs-on'], `\${{ ${WIN_RUNS_ON_EXPR} }}`, 'windows-paths-matrix 经 fromJSON 读取 filter.outputs.windows_runs_on 并默认回落 ["windows-2025"]');
  assert.deepEqual(JSON.parse(/fromJSON\('(\[[^\]]*\])'\)/.exec(runsOn)[1]), ISOLATED_LABELS, '自托管标签只能是中性标签，不许夹带显卡等硬件标签');
  // GitHub 表达式的 && / || 与 JS 一样返回操作数，但字符串 == 不分大小写（'TRUE' / 'True' 也等于 'true'）：把比较换成不分大小写的 eq 后对表达式求值。
  // 大小写变体因此也会路由，这不是漏洞：上面的 bash 生产者只可能输出精确的小写 false / hybrid / true。
  const eq = (a, b) => (typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b);
  const evalRunsOn = (expr, output, value, matrixRunsOn = undefined) => new Function('needs', 'matrix', 'fromJSON', 'eq', `return ${expr.replace(/([A-Za-z0-9_.]+)\s*==\s*('[^']*')/g, 'eq($1, $2)')};`)(
    { filter: { outputs: { [output]: value } } },
    { runs_on: matrixRunsOn },
    JSON.parse,
    eq,
  );
  for (const [value, matrixRunsOn, want] of [
    ['true', 'ubuntu-24.04', ISOLATED_LABELS],
    ['TRUE', undefined, ISOLATED_LABELS],
    ['True', ISOLATED_LABELS, ISOLATED_LABELS],
    ['hybrid', ISOLATED_LABELS, ISOLATED_LABELS],
    ['hybrid', 'ubuntu-24.04', 'ubuntu-24.04'],
    ['hybrid', '', 'ubuntu-24.04'],
    ['hybrid', undefined, 'ubuntu-24.04'],
    // 非可信 / false 时即便 matrix.runs_on 被篡改成自托管标签也必须强制落回托管 ubuntu-24.04（纵深防御）
    ['false', ISOLATED_LABELS, 'ubuntu-24.04'],
    ['', ISOLATED_LABELS, 'ubuntu-24.04'],
    ['1', ISOLATED_LABELS, 'ubuntu-24.04'],
    [' true', ISOLATED_LABELS, 'ubuntu-24.04'],
    [' hybrid', ISOLATED_LABELS, 'ubuntu-24.04'],
  ]) {
    assert.deepEqual(evalRunsOn(RENDER_RUNS_ON_EXPR, 'use_isolated_render', value, matrixRunsOn), want, `use_isolated_render=${JSON.stringify(value)}, matrix.runs_on=${JSON.stringify(matrixRunsOn)} 时 render 应跑在 ${JSON.stringify(want)}`);
  }
  // 端到端串联 planCi({ full: true, renderRunner }) 与 ci.yml 的 runs-on 表达式：核对 false / true / hybrid 三态全部 12 路
  const hybridIsoSet = new Set(['golden', 'smoke', 'tests-beiming-a', 'tests-rest-a', 'tests-render-env']);
  for (const mode of ['false', 'true', 'hybrid']) {
    const plan = planCi({ full: true, renderRunner: mode });
    assert.equal(plan.render.length, 12);
    let isoCount = 0;
    for (const leg of plan.render) {
      const actual = evalRunsOn(RENDER_RUNS_ON_EXPR, 'use_isolated_render', mode, leg.runs_on);
      const want = mode === 'true' || (mode === 'hybrid' && hybridIsoSet.has(leg.part)) ? ISOLATED_LABELS : 'ubuntu-24.04';
      assert.deepEqual(actual, want, `mode=${mode} 分片 ${leg.part} 应路由到 ${JSON.stringify(want)}`);
      if (Array.isArray(actual)) isoCount++;
    }
    assert.equal(isoCount, mode === 'true' ? 12 : mode === 'hybrid' ? 5 : 0, `mode=${mode} 自托管路数不符`);
  }
  for (const [value, want] of [[ISOLATED_WIN_JSON, ISOLATED_WIN_LABELS], [HOSTED_WIN_JSON, HOSTED_WIN_LABELS], ['', HOSTED_WIN_LABELS], [undefined, HOSTED_WIN_LABELS]]) {
    assert.deepEqual(evalRunsOn(WIN_RUNS_ON_EXPR, 'windows_runs_on', value), want, `windows_runs_on=${JSON.stringify(value)} 时 windows-paths-matrix 应跑在 ${JSON.stringify(want)}`);
  }
  for (const [value, want] of [[LIGHT_JSON, LIGHT_LABELS], [HOSTED_LIGHT_JSON, HOSTED_LIGHT_LABELS], ['', HOSTED_LIGHT_LABELS], [undefined, HOSTED_LIGHT_LABELS]]) {
    assert.deepEqual(evalRunsOn(LIGHT_RUNS_ON_EXPR, 'light_runs_on', value), want, `light_runs_on=${JSON.stringify(value)} 时 5 个轻量汇总门应跑在 ${JSON.stringify(want)}`);
  }

  // 浏览器与字体缓存及 apt / --with-deps 仅面向 GitHub 托管 runner（托管上与拆分前等价），自托管容器跳过云端缓存并优先复用镜像预装浏览器
  const steps = parsed.jobs.render.steps;
  // Playwright 浏览器缓存键带 runner.environment：托管与自托管的基础镜像不同，不共用同一份浏览器缓存
  const pwCache = steps.find(s => s.name === '缓存 Playwright 浏览器');
  assert.equal(pwCache?.with?.key, PLAYWRIGHT_CACHE_KEY, 'Playwright 缓存键要按 runner.os 与 runner.environment 分键');
  const hostedOnly = steps.filter(s => s.if === HOSTED_ONLY_IF);
  assert.deepEqual(hostedOnly.map(s => s.name), [
    '缓存字体',
    '缓存 Playwright 浏览器',
    '准备 apt 下载缓存目录',
    '缓存 apt 包（Chromium 的系统依赖）',
    '安装 headless shell（playwright-core 锁定版本自带的那一版）与系统依赖',
  ], '字体/Playwright 云端缓存与 apt 系统依赖步骤都要带 runner.environment != \'self-hosted\'');
  // 镜像版本步骤上提到 venv_cache 之前并放宽到全部托管 runner：venv 与 apt 两处缓存键共用同一份 steps.image.outputs.version
  const imageSteps = steps.filter(s => s.id === 'image');
  assert.equal(imageSteps.length, 1, 'render 只能有一步 id: image，重复定义会让后一步的输出覆盖前一步');
  assert.equal(imageSteps[0].if, "runner.environment != 'self-hosted'", '镜像版本步骤须面向全部托管 runner（venv_cache 也要用），不再限定 matrix.setup_browser');
  assert.match(imageSteps[0].run, /echo "version=\$ImageVersion" >> "\$GITHUB_OUTPUT"/, '镜像版本必须经 $GITHUB_OUTPUT 写成步骤输出');
  assert.ok(steps.indexOf(imageSteps[0]) < steps.findIndex(s => s.id === 'venv_cache'), '镜像版本步骤必须排在 venv_cache 之前');
  assert.match(steps.find(s => s.name === '缓存 apt 包（Chromium 的系统依赖）').with?.key, /\$\{\{ steps\.image\.outputs\.version \}\}/, 'apt 缓存键继续复用同一份镜像版本输出');
  assert.ok(hostedOnly.some(s => s.run?.includes('--with-deps')), '--with-deps 安装步骤必须排除自托管');
  const isolatedOnly = steps.filter(s => s.if === ISOLATED_ONLY_IF);
  assert.equal(isolatedOnly.length, 1, 'render 恰有一步只面向自托管隔离容器');
  const [isolated] = isolatedOnly;
  assert.equal(steps[steps.findIndex(s => s.run?.includes('--with-deps')) + 1], isolated, '自托管安装步骤要紧跟在托管的 --with-deps 安装步骤之后');
  assert.match(isolated.run, /CI_PREBAKED_PLAYWRIGHT_DIR:-\/opt\/ci-cache\/ms-playwright/, '自托管安装步骤需优先复用镜像预装 Playwright 目录');
  assert.match(isolated.run, /chromium_headless_shell-\*/, '自托管安装步骤需按 revision 检测预装 chromium_headless_shell-*');
  assert.match(isolated.run, /\.\/node_modules\/\.bin\/playwright-core install chromium-headless-shell\s*$/, '自托管安装步骤末尾需调用 playwright-core install chromium-headless-shell');
  assert.doesNotMatch(`${isolated.name}\n${isolated.run}`, /\bsudo\b|--with-deps|\bapt(?:-get)?\b/, '自托管隔离容器无 sudo、/etc/apt 只读：只装 headless shell，系统依赖由镜像预装');
  // 任何要 sudo、--with-deps 或写 /etc/apt 的步骤都必须明确排除自托管
  for (const s of steps) {
    if (/\bsudo\b|--with-deps|\/etc\/apt/.test(`${s.name}\n${s.run ?? ''}`)) assert.equal(s.if, HOSTED_ONLY_IF, `${s.name} 依赖 sudo / apt，只能跑在 GitHub 托管 runner`);
  }

  // 超时、软件渲染、门控与汇总门全部不变；仅 5 个轻量汇总门接入 light_runs_on，check 保持独立无 filter 等待，其余重型/基础 job 固定在对应托管或隔离标签
  assert.match(jobs.render, /timeout-minutes: 30\b/);
  assert.match(jobs.render, /fail-fast: false/);
  assert.match(jobs.render, /BEIMING_ANGLE: swiftshader/);
  assert.match(jobs.render, /BEIMING_GPU: software-ok/);
  assert.match(jobs.render, /\n {4}if: needs\.filter\.outputs\.run_render == 'true' && needs\.filter\.outputs\.is_draft != 'true'\n/);
  assert.match(jobs['smoke-render'], /needs: \[filter, unit-node24, render\]/);
  for (const k of ['filter', 'rust', 'unit-matrix', 'unit-node24', 'check', 'blender']) {
    assert.equal(parsed.jobs[k]['runs-on'], 'ubuntu-24.04', `${k} 仍固定在 GitHub 托管 ubuntu-24.04`);
  }
  assert.equal(parsed.jobs.check.needs, undefined, 'check 保持独立并行，不额外挂 needs: filter 增加关键路径延迟');
  for (const k of LIGHT_GATE_JOBS) {
    assert.equal(parsed.jobs[k]['runs-on'], `\${{ ${LIGHT_RUNS_ON_EXPR} }}`, `纯轻量汇总门 ${k} 须经 fromJSON 读取 filter.outputs.light_runs_on 并 fail-closed 回落 ["ubuntu-24.04"]`);
  }
  assert.equal(parsed.jobs['windows-paths-matrix']['runs-on'], `\${{ ${WIN_RUNS_ON_EXPR} }}`);
  assert.equal(parsed.jobs['env-smoke-matrix']['runs-on'], '${{ matrix.os }}');
  for (const [k, v] of Object.entries(jobs)) {
    if (k !== 'filter' && k !== 'render') assert.doesNotMatch(v, /use_isolated_render/, `只有 render 按 use_isolated_render 路由，${k} 不得引用`);
    if (k !== 'filter') assert.doesNotMatch(v, /use_isolated_unit/, `unit-matrix 已固定托管 ubuntu-24.04，仅 filter 保留 use_isolated_unit 兼容输出，${k} 不得引用`);
    if (k !== 'filter' && k !== 'windows-paths-matrix') assert.doesNotMatch(v, /windows_runs_on/, `只有 windows-paths-matrix 按 windows_runs_on 路由，${k} 不得引用`);
    if (k !== 'filter' && !LIGHT_GATE_JOBS.includes(k)) {
      assert.doesNotMatch(v, /light_runs_on|ci-light-cpu/, `只有 5 个纯轻量汇总门可按 light_runs_on 路由，重型/基础作业 ${k} 严禁引用 light_runs_on 或 ci-light-cpu`);
    }
  }
});

test('ci.yml：真实执行 filter 的运行器判定脚本：Linux（false / true / hybrid 三态）、Windows 与轻量汇总门（ENABLE_LIGHT_CI_RUNNER）路由各自独立受开关控制，只有直接触发且来源可信才路由，其余一律 fail-closed 落回托管镜像', () => {
  if (process.platform === 'win32') return;   // bash 脚本只在 POSIX 平台执行，结构由上一条测试守卫
  const runner = runnerStepOf(parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true }));
  const PUSH_MAIN = { EVENT_NAME: 'push', GIT_REF: 'refs/heads/main' };
  const DISPATCH = { EVENT_NAME: 'workflow_dispatch', GIT_REF: 'refs/heads/main' };
  // 默认是一笔三个开关均开启的同仓 MEMBER PR，每条用例只改其中几个变量
  const ALLOWED_PR = {
    ENABLE_ISOLATED_CI_RUNNERS: 'true', ENABLE_ISOLATED_WIN_CI_RUNNERS: 'true', ENABLE_LIGHT_CI_RUNNER: 'true',
    EVENT_NAME: 'pull_request', FROM_CALL: '',
    REPO_FULL_NAME: 'owner/repo', GIT_REF: 'refs/pull/7/merge',
    PR_HEAD_REPO: 'owner/repo', PR_AUTHOR_ASSOC: 'MEMBER', PR_USER_TYPE: 'User',
  };
  // [label, overrides, wantLinux ('false'|'true'|'hybrid'), wantWin (boolean), wantLight (boolean)]
  const cases = [
    // Linux、Windows 与轻量开关互相独立，互不串通
    ['仅开 Linux 开关（其余开关未设）', { ENABLE_ISOLATED_CI_RUNNERS: 'true', ENABLE_ISOLATED_WIN_CI_RUNNERS: '', ENABLE_LIGHT_CI_RUNNER: '' }, 'true', false, false],
    ['仅开 Linux 开关（其余开关为 false）', { ENABLE_ISOLATED_CI_RUNNERS: 'true', ENABLE_ISOLATED_WIN_CI_RUNNERS: 'false', ENABLE_LIGHT_CI_RUNNER: 'false' }, 'true', false, false],
    ['Linux hybrid 模式（其余开关未设）', { ENABLE_ISOLATED_CI_RUNNERS: 'hybrid', ENABLE_ISOLATED_WIN_CI_RUNNERS: '', ENABLE_LIGHT_CI_RUNNER: '' }, 'hybrid', false, false],
    ['Linux hybrid 模式 + Windows 开启 + 轻量关闭', { ENABLE_ISOLATED_CI_RUNNERS: 'hybrid', ENABLE_ISOLATED_WIN_CI_RUNNERS: 'true', ENABLE_LIGHT_CI_RUNNER: 'false' }, 'hybrid', true, false],
    ['Linux hybrid 模式 + 轻量开启（Windows 关闭）', { ENABLE_ISOLATED_CI_RUNNERS: 'hybrid', ENABLE_ISOLATED_WIN_CI_RUNNERS: 'false', ENABLE_LIGHT_CI_RUNNER: 'true' }, 'hybrid', false, true],
    ['Linux hybrid 模式 + push main', { ...PUSH_MAIN, ENABLE_ISOLATED_CI_RUNNERS: 'hybrid', ENABLE_ISOLATED_WIN_CI_RUNNERS: 'false', ENABLE_LIGHT_CI_RUNNER: 'true' }, 'hybrid', false, true],
    ['Linux hybrid 模式 + workflow_dispatch', { ...DISPATCH, ENABLE_ISOLATED_CI_RUNNERS: 'hybrid', ENABLE_ISOLATED_WIN_CI_RUNNERS: 'false', ENABLE_LIGHT_CI_RUNNER: 'true' }, 'hybrid', false, true],
    ['Linux hybrid 模式 + fork PR（不可信必落回托管）', { ENABLE_ISOLATED_CI_RUNNERS: 'hybrid', PR_HEAD_REPO: 'someone-else/fork', PR_AUTHOR_ASSOC: 'OWNER' }, 'false', false, false],
    ['Linux hybrid 模式 + Bot PR（不可信必落回托管）', { ENABLE_ISOLATED_CI_RUNNERS: 'hybrid', PR_USER_TYPE: 'Bot', PR_AUTHOR_ASSOC: 'OWNER' }, 'false', false, false],
    ['Linux hybrid 模式 + workflow_call 复用（必落回托管）', { ENABLE_ISOLATED_CI_RUNNERS: 'hybrid', FROM_CALL: 'true' }, 'false', false, false],
    ['仅开 Windows 开关（其余开关未设）', { ENABLE_ISOLATED_CI_RUNNERS: '', ENABLE_ISOLATED_WIN_CI_RUNNERS: 'true', ENABLE_LIGHT_CI_RUNNER: '' }, 'false', true, false],
    ['仅开 Windows 开关（其余开关为 false）', { ENABLE_ISOLATED_CI_RUNNERS: 'false', ENABLE_ISOLATED_WIN_CI_RUNNERS: 'true', ENABLE_LIGHT_CI_RUNNER: 'false' }, 'false', true, false],
    ['仅开轻量开关（其余开关未设）', { ENABLE_ISOLATED_CI_RUNNERS: '', ENABLE_ISOLATED_WIN_CI_RUNNERS: '', ENABLE_LIGHT_CI_RUNNER: 'true' }, 'false', false, true],
    ['仅开轻量开关（其余开关为 false）', { ENABLE_ISOLATED_CI_RUNNERS: 'false', ENABLE_ISOLATED_WIN_CI_RUNNERS: 'false', ENABLE_LIGHT_CI_RUNNER: 'true' }, 'false', false, true],
    // 开关：没设、false、大小写变体、1、带空白都算关
    ...['', 'false', 'TRUE', 'HYBRID', 'Hybrid', '1', ' true', ' hybrid'].map(v => [`三开关均为 ${JSON.stringify(v)}`, { ENABLE_ISOLATED_CI_RUNNERS: v, ENABLE_ISOLATED_WIN_CI_RUNNERS: v, ENABLE_LIGHT_CI_RUNNER: v }, 'false', false, false]),
    ...['', 'false', 'TRUE', '1', ' true'].map(v => [`Windows 开关为 ${JSON.stringify(v)}`, { ENABLE_ISOLATED_WIN_CI_RUNNERS: v }, 'true', false, true]),
    ...['', 'false', 'TRUE', 'True', '1', ' true', 'light'].map(v => [`轻量开关为 ${JSON.stringify(v)}`, { ENABLE_LIGHT_CI_RUNNER: v }, 'true', true, false]),
    // inputs.from_call：只有空串算直接触发；任何非空值（true、false、0、1）都按 workflow_call 复用处理，开关开、事件可信也不路由
    ['workflow_call 复用 + push main', { ...PUSH_MAIN, FROM_CALL: 'true' }, 'false', false, false],
    ['workflow_call 复用 + workflow_dispatch', { ...DISPATCH, FROM_CALL: 'true' }, 'false', false, false],
    ['workflow_call 复用 + 同仓 OWNER PR', { PR_AUTHOR_ASSOC: 'OWNER', FROM_CALL: 'true' }, 'false', false, false],
    ['FROM_CALL=false（显式否认复用）+ 同仓 PR', { FROM_CALL: 'false' }, 'false', false, false],
    ['FROM_CALL=false + push main', { ...PUSH_MAIN, FROM_CALL: 'false' }, 'false', false, false],
    ['FROM_CALL=false + workflow_dispatch', { ...DISPATCH, FROM_CALL: 'false' }, 'false', false, false],
    ['FROM_CALL=0 + 同仓 PR', { FROM_CALL: '0' }, 'false', false, false],
    ['FROM_CALL=1 + 同仓 PR', { FROM_CALL: '1' }, 'false', false, false],
    ['FROM_CALL 带空白 " true" + 同仓 PR', { FROM_CALL: ' true' }, 'false', false, false],
    // fork PR：head 仓库与本仓不完全同名，作者关联再高也不接
    ['fork PR + OWNER', { PR_HEAD_REPO: 'someone-else/fork', PR_AUTHOR_ASSOC: 'OWNER' }, 'false', false, false],
    ['fork PR + CONTRIBUTOR', { PR_HEAD_REPO: 'someone-else/fork', PR_AUTHOR_ASSOC: 'CONTRIBUTOR' }, 'false', false, false],
    ['fork PR + 作者关联为空', { PR_HEAD_REPO: 'someone-else/fork', PR_AUTHOR_ASSOC: '' }, 'false', false, false],
    ['fork PR（本仓的复刻，只是名字前缀相同）+ MEMBER', { PR_HEAD_REPO: 'owner/repository' }, 'false', false, false],
    ['fork PR（大小写不同）+ COLLABORATOR', { PR_HEAD_REPO: 'Owner/Repo', PR_AUTHOR_ASSOC: 'COLLABORATOR' }, 'false', false, false],
    // 同仓 PR 但仓库身份缺失：无从判断是不是 fork，一律 false
    ['PR_HEAD_REPO 为空 + OWNER', { PR_HEAD_REPO: '', PR_AUTHOR_ASSOC: 'OWNER' }, 'false', false, false],
    ['REPO_FULL_NAME 为空 + OWNER', { REPO_FULL_NAME: '', PR_AUTHOR_ASSOC: 'OWNER' }, 'false', false, false],
    ['PR_HEAD_REPO 与 REPO_FULL_NAME 都为空 + MEMBER', { PR_HEAD_REPO: '', REPO_FULL_NAME: '' }, 'false', false, false],
    // 同仓 PR 但作者类型不是 User：Bot、Organization、空串、小写都不接，哪怕关联在白名单里
    ['同仓 PR + Bot + OWNER', { PR_USER_TYPE: 'Bot', PR_AUTHOR_ASSOC: 'OWNER' }, 'false', false, false],
    ['同仓 PR + Bot + MEMBER', { PR_USER_TYPE: 'Bot' }, 'false', false, false],
    ['同仓 PR + 作者类型为空 + COLLABORATOR', { PR_USER_TYPE: '' }, 'false', false, false],
    ['同仓 PR + Organization + OWNER', { PR_USER_TYPE: 'Organization', PR_AUTHOR_ASSOC: 'OWNER' }, 'false', false, false],
    ['同仓 PR + 作者类型小写 user', { PR_USER_TYPE: 'user' }, 'false', false, false],
    ['同仓 PR + 作者类型 "User "（带空白）', { PR_USER_TYPE: 'User ' }, 'false', false, false],
    // 同仓 PR 但作者关联不在白名单
    ...['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE', '', 'FIRST_TIMER', 'owner', 'OWNER ', ' MEMBER'].map(a => [`同仓 PR + 作者关联 ${JSON.stringify(a)}`, { PR_AUTHOR_ASSOC: a }, 'false', false, false]),
    // 放行：同仓 + User + 白名单关联 + 开关 true
    ...['OWNER', 'MEMBER', 'COLLABORATOR'].map(a => [`同仓 PR + ${a}`, { PR_AUTHOR_ASSOC: a }, 'true', true, true]),
    // push：只有 main
    ['push main', PUSH_MAIN, 'true', true, true],
    ['push 其他分支', { EVENT_NAME: 'push', GIT_REF: 'refs/heads/feat/x' }, 'false', false, false],
    ['push 标签', { EVENT_NAME: 'push', GIT_REF: 'refs/tags/v1.0.0' }, 'false', false, false],
    ['push main 的子分支 ref', { EVENT_NAME: 'push', GIT_REF: 'refs/heads/main/x' }, 'false', false, false],
    ['push 但 ref 为空', { EVENT_NAME: 'push', GIT_REF: '' }, 'false', false, false],
    // 手动触发
    ['workflow_dispatch', DISPATCH, 'true', true, true],
    ['workflow_dispatch（任意 ref）', { EVENT_NAME: 'workflow_dispatch', GIT_REF: 'refs/heads/feat/x' }, 'true', true, true],
    // 其余事件一律 false；事件名的空白与大小写变体不算
    ...['schedule', 'workflow_call', 'merge_group', 'issue_comment', ''].map(e => [`事件 ${JSON.stringify(e)}`, { EVENT_NAME: e, GIT_REF: 'refs/heads/main' }, 'false', false, false]),
    ['事件 " push"', { EVENT_NAME: ' push', GIT_REF: 'refs/heads/main' }, 'false', false, false],
    ['事件 Push', { EVENT_NAME: 'Push', GIT_REF: 'refs/heads/main' }, 'false', false, false],
  ];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-ci-runner-'));
  try {
    const output = path.join(tmp, 'output.txt');
    for (const [label, overrides, wantLinux, wantWin, wantLight] of cases) {
      const vars = { ...ALLOWED_PR, ...overrides };
      // 只带脚本自己声明的 env 键与 GITHUB_OUTPUT，不继承本机环境（证明脚本不依赖平台内置的 GITHUB_REPOSITORY / GITHUB_REF），
      // 也在空目录里跑：证明不依赖检出
      const env = Object.fromEntries(Object.keys(runner.env).map(k => [k, vars[k] ?? '']));
      fs.writeFileSync(output, '');
      const r = spawnSync('bash', ['-c', runner.run], { cwd: tmp, env: { GITHUB_OUTPUT: output, ...env }, encoding: 'utf8' });
      assert.equal(r.status, 0, `[${label}] 判定步骤不得失败：${r.stdout} ${r.stderr}`);
      assert.equal(r.stderr, '', `[${label}] 不应有 stderr 输出`);
      const wantWinJson = wantWin ? ISOLATED_WIN_JSON : HOSTED_WIN_JSON;
      const wantLightJson = wantLight ? LIGHT_JSON : HOSTED_LIGHT_JSON;
      const wantUnit = wantLinux === 'true' ? 'true' : 'false';
      assert.equal(
        fs.readFileSync(output, 'utf8'),
        `use_isolated_render=${wantLinux}\nuse_isolated_unit=${wantUnit}\nwindows_runs_on=${wantWinJson}\nlight_runs_on=${wantLightJson}\n`,
        `[${label}] 的路由输出`,
      );
      const wantLinuxLog = wantLinux === 'true'
        ? /render → 隔离自托管运行器（self-hosted,linux,x64,ci-isolated-cpu）；unit-shard 固定托管 ubuntu-24\.04/
        : wantLinux === 'hybrid'
          ? /render → 混合并发路由（golden\/smoke\/tests-beiming-a\/tests-rest-a\/tests-render-env → self-hosted,linux,x64,ci-isolated-cpu；其余分片与 unit-shard → GitHub 托管 ubuntu-24\.04）/
          : /render → GitHub 托管 ubuntu-24\.04.*unit-shard 固定托管 ubuntu-24\.04/;
      assert.match(r.stdout, wantLinuxLog, `[${label}] 日志要写明 Linux 路由结果`);
      assert.match(r.stdout, wantWin ? /windows-paths → 隔离自托管运行器/ : /windows-paths → GitHub 托管 windows-2025/, `[${label}] 日志要写明 Windows 路由结果`);
      assert.match(r.stdout, wantLight ? /light-gates → 独立轻量自托管运行器（self-hosted,linux,x64,ci-light-cpu）/ : /light-gates → GitHub 托管 ubuntu-24\.04/, `[${label}] 日志要写明轻量汇总门路由结果`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 分片的测试全集：按矩阵每一路的 tests_args 让 run-tests 只列不跑，取出各路实际会跑的测试文件
function listSuites(args) {
  const r = spawnSync(process.execPath, [path.join(REPO, 'tools/run-tests.mjs'), '--list', '--json', ...args], { cwd: REPO, encoding: 'utf8' });
  assert.equal(r.status, 0, `run-tests --list ${args.join(' ')} 失败（域名写错会退出 2）：${r.stderr}`);
  return JSON.parse(r.stdout).suites;
}
// 矩阵每一路的 [片名, run-tests 参数]；render 的测试片另带 setupBrowser / requireCaps / shard
const legArgs = legs => legs.map(l => [l.part, l.tests_args.split(/\s+/)]);
const renderLegsOf = () => FULL.render.filter(l => l.part !== 'smoke' && l.part !== 'golden').map(l => ({ part: l.part, args: l.tests_args.split(/\s+/), setupBrowser: l.setup_browser, requireCaps: l.require_caps.split(','), shard: l.shard, shardDomain: l.shard_domain, extraOnly: l.extra_only }));

// 真实源码扫描（结合 suite.json 显式 requires 声明）：识别域内测试文件是否直接或经声明依赖无头浏览器（Playwright/Chromium）或 FFmpeg/ffprobe。
// 若某域仅通过跨目录辅助模块间接启动浏览器或 FFmpeg，应在 tests/<域>/suite.json 的 requires 中显式声明 ["browser"] / ["ffmpeg"]，
// 本函数会同时采信 suite.json 的 requires 与测试文件源码扫描结果，避免间接媒体依赖落进无浏览器/FFmpeg 的 unit-node24。
function domainMediaDeps(files, config = {}) {
  const reqs = new Set(Array.isArray(config?.requires) ? config.requires : []);
  let browser = reqs.has('browser');
  let ffmpeg = reqs.has('ffmpeg');
  for (const rel of files) {
    if (rel === 'tests/ci/workflows.test.mjs') continue; // 避免本守卫函数自身正则字面量自匹配
    const code = read(rel).replace(/^\s*(?:\/\/|#).*$/gm, '');
    const importsBrowserHelper =
      /import\b[^\n]*(?:ci\/browser\.mjs|host\/page\/|render\/lib\/gpu\.mjs|playwright-core)/.test(code) ||
      /await\s+import\([^)]*(?:playwright-core|ci\/browser\.mjs|host\/page\/|engine\/render\/page\.mjs)/.test(code);
    if (
      importsBrowserHelper ||
      /\b(?:launchBrowser|haveBrowser|openFilm)\s*\(/.test(code) ||
      /\bchromium\.launch\b/.test(code) ||
      /browserType\.launch/.test(code)
    ) {
      browser = true;
    }
    if (
      /\b(?:hasFfmpeg|hasFFmpeg|haveFfmpeg|ffmpegOk|which_ffmpeg|hasMediaTools|ffmpegBins|FFMPEG\(\)|FFPROBE\(\))\b/.test(code) ||
      /(?:spawnSync|execFileSync|spawn|execFile)\s*\(\s*(?:process\.env\.FFMPEG\s*\|\|\s*)?['"]ff(?:mpeg|probe)['"]/.test(code) ||
      /\['ffmpeg',\s*'ffprobe'\]/.test(code) ||
      /shutil\.which\(['"]ff(?:mpeg|probe)['"]\)/.test(code) ||
      /import\b[^\n]*render\/lib\/ffmpeg\.mjs/.test(code) ||
      (/import\b[^\n]*env\/lib\/ffmpeg\.mjs/.test(code) && !/sh-ffmpeg\.test\.mjs$/.test(rel))
    ) {
      ffmpeg = true;
    }
  }
  return { browser, ffmpeg };
}

// filter 给出的计划是对象数组，而 GitHub Actions 要求 strategy.matrix 是键值映射：数组只能挂在 matrix.include 下，
// 写成 `matrix: ${{ fromJSON(...) }}` 时语法检查能过，filter 通过后三个矩阵一展开就整体失败
test('ci.yml：三个动态矩阵（unit-matrix、render、windows-paths-matrix）的 strategy.matrix 是只含 include 键的对象映射，filter 的计划挂在 include 下，不得把数组表达式直接赋给 strategy.matrix', () => {
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });
  const plans = [FULL, planCi({ domains: ['audio'], testOnly: true }), planCi({ domains: ['beiming'] })];
  for (const [job, key] of [['unit-matrix', 'unit'], ['render', 'render'], ['windows-paths-matrix', 'windows']]) {
    const matrix = parsed.jobs[job].strategy.matrix;
    assert.ok(matrix && typeof matrix === 'object' && !Array.isArray(matrix), `${job} 的 strategy.matrix 必须是对象映射，不能是数组`);
    assert.deepEqual(Object.keys(matrix), ['include'], `${job} 的 strategy.matrix 只能有 include 一个键`);
    assert.equal(matrix.include, `\${{ fromJSON(needs.filter.outputs.plan || '{}').${key} }}`, `${job} 的 include 要取 filter 的分片计划`);
    for (const plan of plans) {
      const legs = plan[key];
      assert.ok(Array.isArray(legs) && legs.length > 0, `${job}：任何计划都至少有一路，否则 include 展开出空矩阵`);
      assert.ok(legs.every(l => l && typeof l === 'object' && !Array.isArray(l) && Object.keys(l).length > 0), `${job}：计划的每一路都得是非空对象，include 才认`);
    }
  }
});

// --kind node 合并分片的非静默守卫（non-silent --kind node static guard），单独成一个用例：不被上面「不重不漏」的任何一条断言遮住。
// tests-beiming（--only beiming,audio --kind node）与 tests-api-prod（--only …,audio --kind node）按 --kind node 只跑 Node 套件；
// 除由 render (tests-audio)（Linux）与 windows-paths (tests-audio-py-a / b)（Windows）显式承接 audio:python 的 audio 域外，
// 其余任何认领域都不得存在 :python 测试套件。Fail-Closed：未来有人在这些域新增 .py 测试时本守卫必红，防止被 --kind node 静默漏跑。
test('--kind node 合并分片与 extra_only 的非静默守卫：任何被 --kind node 或 extra_only 认领的域（audio 除外）不得存在 :python 测试套件，否则新增的 .py 测试会被 --kind node 静默漏跑', () => {
  const pyByDomain = new Map();
  for (const s of listSuites([])) {
    if (s.kind !== 'python') continue;
    pyByDomain.set(s.domain, [...(pyByDomain.get(s.domain) ?? []), ...s.files]);
  }
  assert.ok((pyByDomain.get('audio') ?? []).length > 0, 'audio:python 套件必须确实由别的分片承接，audio 豁免才成立');
  const allNodeLegs = [
    ...UNIT_LEGS.map(l => ['unit-matrix', l]),
    ...WINDOWS_LEGS.map(l => ['windows-paths-matrix', l]),
    ...RENDER_LEGS.map(l => ['render', l]),
  ];
  assert.ok(allNodeLegs.length > 0, '至少检查一个矩阵分片');
  for (const [matrix, leg] of allNodeLegs) {
    const args = leg.tests_args ? leg.tests_args.split(/\s+/) : [];
    const kindIdx = args.indexOf('--kind');
    const isNode = kindIdx !== -1 && args[kindIdx + 1] === 'node';
    const claimed = [];
    if (isNode) {
      const onlyIdx = args.indexOf('--only');
      if (onlyIdx !== -1) claimed.push(...args[onlyIdx + 1].split(',').filter(d => d !== 'audio'));
    }
    if (leg.extra_only) {
      const extraDomains = leg.extra_only.split(',');
      for (const d of extraDomains) {
        assert.deepEqual(pyByDomain.get(d) ?? [], [], `Fail-Closed：${matrix} 的 ${leg.part}（extra_only=${leg.extra_only}）捎带域 ${d} 存在 Python 测试套件，请先处理`);
      }
      claimed.push(...extraDomains);
    }
    if (!claimed.length) continue;
    for (const d of [...new Set(claimed)]) {
      assert.deepEqual(pyByDomain.get(d) ?? [], [], `Fail-Closed：${matrix} 的 ${leg.part}（--kind node / extra_only）认领的域 ${d} 出现了 Python 测试套件，会被 --kind node 静默漏跑：请改用不带 --kind node 的分片，或把该域挪出这一路`);
    }
  }
});

test('分片不重不漏且按真实媒体依赖划分：windows-paths 十三路测试（audio:python 按文件分三片，纯 Node 分片显式 needs_python: false）、Node 22 五片、Node 24（unit-node24 两片 + render 十片，beiming / engine 按文件分两片，tests-beiming-a 捎带 qa）各自并起来等于全集，纯单测域不进重型渲染镜像、需浏览器/FFmpeg 域留在对应渲染分片；四个矩阵与汇总门都取 filter 的分片计划', () => {
  const jobs = jobsOf(read('.github/workflows/ci.yml'));
  const allSuites = listSuites([]);
  const all = allSuites.flatMap(s => s.files.map(f => `${s.domain}:${f}`)).sort();
  assert.ok(all.length > 100, '默认全集不该这么少');

  // 0) 四个矩阵与要核对的各路都不手写，取 filter 的同一份计划；ci.yml 里不再有手写的分片清单
  for (const [job, key, gate] of [['unit-node24', 'unit24', 'smoke-render'], ['unit-matrix', 'unit', 'unit'], ['render', 'render', 'smoke-render'], ['windows-paths-matrix', 'windows', 'windows-paths']]) {
    assert.ok(jobs[job].includes(`include: \${{ fromJSON(needs.filter.outputs.plan || '{}').${key} }}`), `${job} 的矩阵要取 filter 的分片计划`);
    assert.ok(!/^ {6}matrix: \{\{/m.test(jobs[job]), `${job} 不得把数组表达式直接赋给 strategy.matrix（写成 matrix.include）`);
    assert.doesNotMatch(jobs[job], /- part: /, `${job} 不再手写分片清单`);
    assert.ok(jobs[gate].includes(`fromJSON(needs.filter.outputs.plan || '{}').${key}_gate`), `${gate} 要核对的各路要取 filter 的分片计划`);
  }

  // 1) windows-paths 十四路测试不重不漏（core 只跑检查与路径编码，不跑测试；audio:python 三分；tests-rest-a/b 二分 ci；tests-offscreen-a/b 二分 offscreen）
  const winTestLegs = FULL.windows.filter(l => l.part !== 'core');
  assert.equal(winTestLegs.length, 14, 'windows-paths-matrix 应有 core + 14 路测试分片');
  assert.deepEqual(WINDOWS_LEGS.filter(l => l.always).map(l => l.part), ['core'], 'core 一路在任何计划里都跑');
  for (const plan of [FULL, planCi({ domains: ['audio'], testOnly: true }), planCi({ domains: ['beiming'] })]) assert.ok(plan.windows.some(l => l.part === 'core'), '任何计划都含 core');
  for (const l of FULL.windows) assert.equal(typeof l.needs_python, 'boolean', `windows-paths (${l.part}) 须显式输出布尔 needs_python（防止 GHA null == false 误跳过 Python）`);
  const winSeen = new Map();
  const winDomainClaim = new Map();
  const winLegFiles = new Map();
  {
    for (const leg of winTestLegs) {
      const args = leg.tests_args.split(/\s+/);
      const suites = listSuites(args).map(s => {
        if (!leg.shard) return s;
        assert.equal(s.domain, leg.shard_domain);
        assert.equal(s.kind, s.domain === 'audio' ? 'python' : 'node');
        return { ...s, files: splitWindows(s.domain, s.files)[leg.shard] };
      });
      const legList = [];
      for (const s of suites) {
        const key = `${s.domain}:${s.kind}${leg.shard ? `#${leg.shard}` : ''}`;
        assert.ok(!winDomainClaim.has(key), `windows-paths-matrix：套件 ${key} 被 ${winDomainClaim.get(key)} 与 ${leg.part} 重复认领`);
        winDomainClaim.set(key, leg.part);
        for (const f of s.files.map(file => `${s.domain}:${file}`)) {
          assert.ok(!winSeen.has(f), `windows-paths-matrix：${f} 同时在 ${winSeen.get(f)} 与 ${leg.part} 两路里跑`);
          winSeen.set(f, leg.part);
          legList.push({ domain: s.domain, kind: s.kind, file: f.slice(s.domain.length + 1) });
        }
      }
      winLegFiles.set(leg.part, legList);
    }
    assert.deepEqual([...winSeen.keys()].sort(), all, 'windows-paths-matrix 各路并起来要恰好等于不分片时的全集（zero-skip parity）');
    const winOnlyDomains = [...new Set(winTestLegs.flatMap(l => {
      const args = l.tests_args.split(/\s+/);
      return args[0] === '--only' ? args[1].split(',') : [];
    }))].sort();
    const winSkipLegs = winTestLegs.filter(l => l.tests_args.startsWith('--skip '));
    assert.equal(winSkipLegs.length, 1, 'windows-paths-matrix 要恰有一片用 --skip 兜底');
    assert.equal(winSkipLegs[0].part, 'tests-other', 'windows-paths-matrix 的兜底片必须是 tests-other（保留 fetch-depth: 0）');
    assert.deepEqual(winSkipLegs[0].tests_args.split(/\s+/)[1].split(',').sort(), winOnlyDomains, 'windows-paths-matrix 兜底片的 --skip 必须恰好等于其余各片 --only 的并集');
    const winRestDomains = new Set(listSuites(winSkipLegs[0].tests_args.split(/\s+/)).map(s => s.domain));
    assert.ok(winRestDomains.has('tools') && winRestDomains.has('golden'), 'windows-paths-matrix 的 tests-other 必须继续覆盖需完整历史的 tools 与 golden 域');
    assert.ok((winLegFiles.get('tests-rest-a') ?? []).length > 0 && (winLegFiles.get('tests-rest-b') ?? []).length > 0, 'windows-paths tests-rest-a 与 tests-rest-b 均须非空');
    // Fail-Closed Python 覆盖守卫：扫描全仓所有 test_*.py 套件、suite.json 的 python 能力声明与直接调用 Python 的 Node 测试，严禁任何 needs_python: false 分片认领
    const discoveredSuites = discover(REPO);
    for (const s of discoveredSuites) {
      assert.equal(s.configError, null, `Fail-Closed：tests/${s.domain}/suite.json 必须合法，否则无法验证 requires：${s.configError}`);
    }
    const hasPyReq = reqs => (reqs ?? []).some(r => /^python(?::|$)/i.test(r));
    const pyDomains = new Set([
      ...allSuites.filter(s => s.kind === 'python' || hasPyReq(s.requires)).map(s => s.domain),
      ...discoveredSuites.filter(s => s.kind === 'python' || hasPyReq(s.config?.requires)).map(s => s.domain),
    ]);
    const directPyRe = /(?:resolvePython|pythonEnv|tools\/env\/py\.mjs|beiming\/jobs\/python\/py\.mjs|beiming\/comp\/script-audio\.mjs|tools\/audio\/qa\.mjs|tools\/fonts\/subset\.mjs|(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"`](?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?['"`]|\bBEIMING_PY(?:THON)?\b)/;
    assert.equal(FULL.windows.find(l => l.part === 'core')?.needs_python, true, 'Fail-Closed：core 跑字体子集与 py_compile，绝不可设 needs_python: false');
    for (const leg of winTestLegs.filter(l => l.needs_python === false)) {
      assert.notEqual(leg.shard_domain, 'audio', `Fail-Closed：audio-py 路由 ${leg.part} 绝不可设 needs_python: false`);
      assert.ok(!leg.tests_args.startsWith('--skip '), `Fail-Closed：--skip 兜底片 ${leg.part} 绝不可设 needs_python: false`);
      const claimed = winLegFiles.get(leg.part) ?? [];
      assert.ok(claimed.length > 0, `needs_python: false 分片 ${leg.part} 不得为空`);
      for (const { domain, kind, file } of claimed) {
        assert.notEqual(kind, 'python', `Fail-Closed：needs_python: false 分片 ${leg.part} 认领了 Python 测试 ${file}`);
        assert.ok(!pyDomains.has(domain), `Fail-Closed：needs_python: false 分片 ${leg.part} 认领了含 test_*.py 或声明 python 能力的域 ${domain}`);
        assert.doesNotMatch(read(file), directPyRe, `Fail-Closed：needs_python: false 分片 ${leg.part} 里的 Node 测试 ${file} 直接依赖 Python`);
      }
    }
  }

  // 1b) Node 22 的 unit-matrix 各片不重不漏：覆盖全部 Node 22 *.test.mjs（含 audio 域全部 .test.mjs）与非 audio 的 Python 套件；
  //     tests-beiming-a/b/c 三分 beiming:node，tests-ci 合并跑 ci 与 audio（--kind node），tests-rest-c 分担重域，且不装 FFmpeg、仅 tests-media / tests-rest-a/b/c 生成演示字体
  const audioPyFiles = allSuites.filter(s => s.domain === 'audio' && s.kind === 'python').flatMap(s => s.files.map(f => `${s.domain}:${f}`)).sort();
  const audioNodeFiles = allSuites.filter(s => s.domain === 'audio' && s.kind === 'node').flatMap(s => s.files.map(f => `${s.domain}:${f}`)).sort();
  assert.ok(audioPyFiles.length > 0 && audioNodeFiles.length > 0, 'audio 域应同时存在 Node 与 Python 测试套件');
  const audioPySet = new Set(audioPyFiles);
  const unitShards = legArgs(FULL.unit);
  assert.equal(unitShards.length, 8, 'unit-matrix 应有 8 片（含 tests-beiming-a/b/c 与 tests-rest-a/b/c）');
  {
    const seen = new Map();
    for (const leg of FULL.unit) {
      const args = leg.tests_args.split(/\s+/);
      const suites = listSuites(args).map(s => {
        if (!leg.shard) return s;
        assert.equal(s.domain, leg.shard_domain);
        assert.equal(s.kind, 'node');
        return { ...s, files: splitBeiming(s.files)[leg.shard] };
      });
      for (const s of suites) {
        for (const f of s.files.map(file => `${s.domain}:${file}`)) {
          assert.ok(!seen.has(f), `unit-matrix：${f} 同时在 ${seen.get(f)} 与 ${leg.part} 两路里跑`);
          seen.set(f, leg.part);
        }
      }
    }
    assert.deepEqual([...seen.keys()].sort(), all.filter(f => !audioPySet.has(f)), 'unit-matrix 各片并起来必须覆盖除 audio:python 外的全部测试（含全部 Node 22 *.test.mjs）');
    for (const f of audioNodeFiles) assert.equal(seen.get(f), 'tests-ci', `Node 22 unit-shard (tests-ci) 必须 100% 覆盖 audio Node 测试：${f}`);
    for (const f of audioPyFiles) assert.equal(seen.has(f), false, `unit-shard 不再重复跑 audio Python 测试：${f}`);
    assert.deepEqual(unitShards.find(([p]) => p === 'tests-ci')?.[1], ['--only', 'ci,audio', '--kind', 'node'], 'tests-ci 合并跑 ci 与 audio:node');
    assert.deepEqual(unitShards.find(([p]) => p === 'tests-rest-a')?.[1], ['--only', 'engine,offscreen'], 'tests-rest-a 均衡承接 engine/offscreen');
    assert.deepEqual(unitShards.find(([p]) => p === 'tests-rest-c')?.[1], ['--only', 'core,comp,native,paint,c-style,qa,render,production,style'], 'tests-rest-c 均衡分担原 tests-rest-b 重域');
    assert.doesNotMatch(jobs['unit-matrix'], /FFMPEG_URL|beiming-ffmpeg|audio-ffmpeg/, 'unit-matrix 移除重复 FFmpeg 安装步骤');
    const unitParsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true }).jobs['unit-matrix'];
    const unitFonts = unitParsed.steps.find(s => s.name === '生成测试所需的演示字体');
    assert.equal(unitFonts?.if, "matrix.part == 'tests-media' || matrix.part == 'tests-rest-a' || matrix.part == 'tests-rest-b' || matrix.part == 'tests-rest-c'", 'unit-matrix 仅 tests-media 与 tests-rest-a/b/c 生成演示字体子集');
    const onlyDomains = [...new Set(unitShards.flatMap(([, args]) => (args[0] === '--only' ? args[1].split(',') : [])))].sort();
    const skipShards = unitShards.filter(([, args]) => args[0] === '--skip');
    assert.equal(skipShards.length, 1, 'unit-matrix 要恰有一片用 --skip 兜底');
    assert.deepEqual(skipShards[0][1][1].split(',').sort(), onlyDomains, '兜底片的 --skip 必须恰好等于其余各片 --only 的并集');
    assert.match(jobs['unit-matrix'], /name: unit-shard \(\$\{\{ matrix\.part \}\}\)\n/, '各片的检查名是 unit-shard (<片名>)');
    assert.match(jobs['unit-matrix'], /--report out\/ci\/unit-node22-\$\{\{ matrix\.part \}\}\.json/, '各片的报告文件各用自己的名字，不撞');
    assert.match(jobs['unit-matrix'], /name: unit-node22-\$\{\{ matrix\.part \}\}\n/, '各片的报告产物各用自己的名字，不撞');
    assert.match(jobs['unit-matrix'], /timeout-minutes: 15\b/, '单片上限保持 15 分钟，不放宽');
    assert.match(jobs['unit-matrix'], /needs: filter\n/, 'unit-matrix 依赖 filter 取计划');
    assert.doesNotMatch(jobs['unit-matrix'], /\n {4}if:/, 'unit-matrix 不带 job 级 if：文档类 PR 也始终跑');
    assert.match(jobs['unit-matrix'], /fail-fast: false/);
    assert.deepEqual(FULL.unit_gate.split('\n'), unitShards.map(([part]) => `unit-shard (${part})`), 'unit 汇总门全量计划的各路要与 unit-matrix 各片逐项一致');
  }

  // 2) Node 24（unit-node24 三片 + render 十路测试分片）不重不漏
  assert.deepEqual(FULL.unit24.map(l => l.part), ['unit-node24-a', 'unit-node24-b', 'unit-node24-c']);
  assert.equal(FULL.unit24_gate, 'unit-node24-a\nunit-node24-b\nunit-node24-c');
  assertUnitNode24Steps(parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true }).jobs['unit-node24']);
  const renderLegs = renderLegsOf();
  assert.equal(renderLegs.length, 10, 'render 应有 10 路测试分片');
  const node24Legs = [
    ...FULL.unit24.map(l => ({ part: l.part, args: l.tests_args.split(/\s+/), shard: l.shard ?? null, shardDomain: l.shard_domain ?? null, setupBrowser: false, hasFfmpeg: false, requireCaps: ['python'] })),
    ...renderLegs.map(l => ({ ...l, hasFfmpeg: true })),
  ];
  const seenN24 = new Map();
  const domainToLeg = new Map();
  for (const leg of node24Legs) {
    // 带 shard 的几片只跑分片函数分给它的文件（与 tests/ci/shard-tests.mjs 同一个函数）：beiming 按 BEIMING_SPLIT、engine 按 splitEngine、audio:python 按 splitAudioPy、ci 按 splitCi
    const suites = listSuites(leg.args).map(s => {
      if (!leg.shard) return s;
      assert.equal(s.domain, leg.shardDomain, `${leg.part} 的 shard 只作用于 ${leg.shardDomain} 域，发现 ${s.id}`);
      if (s.id === 'beiming:node') return { ...s, files: splitBeiming(s.files)[leg.shard] };
      if (s.id === 'engine:node') return { ...s, files: splitEngine(s.files)[leg.shard] };
      if (s.id === 'audio:python') return { ...s, files: splitAudioPy(s.files)[leg.shard] };
      if (s.id === 'ci:node') return { ...s, files: splitCi(s.files)[leg.shard] };
      if (s.id === 'audio:node' && leg.part === 'tests-audio-a') return s;
      return assert.fail(`${leg.part} 分片目前只支持 beiming:node / engine:node / ci:node / audio:python（tests-audio-a 捎带 audio:node），发现 ${s.id} 时请先扩展 tests/ci/shard-tests.mjs 与分片表`);
    });
    // --extra-only 捎带的域全量跑（不分片）：tests-beiming-a 捎带 qa:node；同步断言 extra_only 域无非 Node 套件
    if (leg.extraOnly) {
      const extraSuites = listSuites(['--only', leg.extraOnly]);
      assert.ok(extraSuites.length > 0, `捎带域 ${leg.extraOnly} 必须有测试套件`);
      assert.ok(extraSuites.every(s => s.kind === 'node'), `extra_only 域 ${leg.extraOnly} 必须只含 Node 套件，发现 ${extraSuites.find(s => s.kind !== 'node')?.id}`);
      suites.push(...extraSuites.filter(s => s.kind === 'node'));
    }
    for (const s of suites) {
      const key = `${s.domain}${leg.shard && s.domain === leg.shardDomain ? `#${leg.shard}` : ''}`;
      if (domainToLeg.has(key)) assert.equal(domainToLeg.get(key), leg, `域 ${key} 被拆到多个 Node 24 分片`);
      domainToLeg.set(key, leg);
      for (const f of s.files.map(file => `${s.domain}:${file}`)) {
        assert.ok(!seenN24.has(f), `Node 24：${f} 同时在 ${seenN24.get(f)} 与 ${leg.part} 两路里跑`);
        seenN24.set(f, leg.part);
      }
    }
  }
  assert.deepEqual([...seenN24.keys()].sort(), all, 'Node 24（unit-node24 + render 九片）并起来要恰好等于不分片时的全集');
  // 0 漏检双平台硬守卫：audio 域全部 Python 3.12 套件必须由 render (tests-audio-a / b)（Linux）与 windows-paths (tests-audio-py-a / b)（Windows）双平台 100% 覆盖
  for (const f of audioPyFiles) {
    assert.ok(['tests-audio-a', 'tests-audio-b'].includes(seenN24.get(f)), `render (tests-audio-a/b)（Linux）必须 100% 覆盖 audio Python 套件：${f}（实际 ${seenN24.get(f)}）`);
    assert.ok(['tests-audio-py-a', 'tests-audio-py-b', 'tests-audio-py-c'].includes(winSeen.get(f)), `windows-paths (tests-audio-py-a/b/c)（Windows）必须 100% 覆盖 audio Python 套件：${f}（实际 ${winSeen.get(f)}）`);
  }
  for (const f of audioNodeFiles) {
    assert.equal(seenN24.get(f), 'tests-audio-a', `render (tests-audio-a)（Linux）必须 100% 覆盖 audio Node 套件：${f}`);
    assert.equal(winSeen.get(f), 'tests-api-prod', `windows-paths (tests-api-prod) 必须 100% 覆盖 audio Node 套件：${f}`);
  }

  // 3) 真实源码扫描 + suite.json requires 核对每个域的 browser / ffmpeg 依赖，验证域划分严格符合真实能力需求
  const infoByDomain = new Map();
  for (const s of allSuites) {
    if (!infoByDomain.has(s.domain)) infoByDomain.set(s.domain, { files: [], config: { requires: [] } });
    const info = infoByDomain.get(s.domain);
    info.config.requires = [...new Set([...info.config.requires, ...(s.requires ?? [])])];
    info.files.push(...s.files);
  }
  for (const [domain, info] of [...infoByDomain.entries()].sort()) {
    const deps = domainMediaDeps(info.files, info.config);
    const leg = [...domainToLeg].find(([k]) => k.split('#')[0] === domain)?.[1];
    assert.ok(leg, `域 ${domain} 未分配到任何 Node 24 分片`);
    if (deps.browser) {
      assert.equal(leg.setupBrowser, true, `域 ${domain} 实际依赖无头浏览器，必须留在装浏览器的 render 分片（当前在 ${leg.part}）`);
      assert.ok(leg.requireCaps.includes('browser'), `域 ${domain} 所在分片 ${leg.part} 必须声明 --require browser`);
    }
    if (deps.ffmpeg) {
      assert.equal(leg.hasFfmpeg, true, `域 ${domain} 实际依赖 FFmpeg，必须留在装 FFmpeg 的 render 分片（当前在 ${leg.part}）`);
      assert.ok(leg.requireCaps.includes('ffmpeg'), `域 ${domain} 所在分片 ${leg.part} 必须声明 --require ffmpeg`);
    }
    if (!deps.browser && !deps.ffmpeg) {
      assert.match(leg.part, /^unit-node24-[abc]$/, `纯单测域 ${domain} 不依赖浏览器与 FFmpeg，应放入轻量 unit-node24 而非重型 ${leg.part}`);
    }
  }

  // windows-paths 的检查与路径编码只在 core 一路里跑，且仍在失败后照跑（if: always()）；core 一路不跑测试；纯 Node 分片跳过 Python/pip/字体，FFmpeg 仅给 tests-audio-py-a/b/c 安装
  const steps = jobs['windows-paths-matrix'].split(/\n {6}- /);
  for (const re of [/node tools\/check-all\.mjs --skip tests/, /node tests\/ci\/windows-paths\.mjs/]) {
    const step = steps.find(x => re.test(x));
    assert.match(step, /if: always\(\) && matrix\.part == 'core'/);
  }
  assert.match(steps.find(x => /node tools\/run-tests\.mjs/.test(x)), /if: matrix\.part != 'core' && !matrix\.shard\n/, '非 shard 测试分片走 run-tests.mjs，core 与 shard 分片不走它');
  const winShardStep = steps.find(x => /node tests\/ci\/shard-tests\.mjs/.test(x));
  assert.ok(winShardStep, 'windows-paths-matrix 须包含 shard-tests.mjs 执行步骤');
  assert.match(winShardStep, /if: matrix\.shard\n/);
  assert.match(winShardStep, /--windows --domain "\$env:SHARD_DOMAIN" --part "\$env:SHARD" --parallel --report out\/ci\/windows-unit-\$\{\{ matrix\.part \}\}\.json/, 'shard 步骤须用矩阵的 shard_domain 而不是硬编码 audio');
  assert.match(steps.find(x => /actions\/setup-python@/.test(x)), /if: matrix\.needs_python != false\n/, 'setup-python 须用 matrix.needs_python != false 门控');
  assert.match(steps.find(x => /id: image\b/.test(x)), /if: runner\.environment != 'self-hosted' && matrix\.needs_python != false\n/, 'Windows 镜像版本记录须排除自托管且用 matrix.needs_python != false 门控');
  assert.match(steps.find(x => /id: venv_cache\b/.test(x)), /if: runner\.environment != 'self-hosted' && matrix\.needs_python != false\n/, 'Windows .venv-ci 缓存须排除自托管且用 matrix.needs_python != false 门控');
  assert.match(steps.find(x => /id: venv\b/.test(x)), /if: matrix\.needs_python != false\n/, 'Windows .venv-ci 准备与验真须用 matrix.needs_python != false 门控');
  assert.match(steps.find(x => /FFMPEG_WIN_URL/.test(x)), /if: matrix\.shard_domain == 'audio'\n/, 'FFmpeg 仅给 tests-audio-py-a/b/c 安装');
  assert.match(steps.find(x => /tools\/fonts\/subset\.mjs/.test(x)), /if: matrix\.part == 'core' \|\| startsWith\(matrix\.part, 'tests-core-media-'\) \|\| matrix\.part == 'tests-other'\n/, '离线字体子集仅给需要 wonderx 字体的分片生成');
  assert.match(jobs['windows-paths-matrix'], /fail-fast: false/);
  assert.match(jobs['windows-paths-matrix'], /name: windows-paths-\$\{\{ matrix\.part \}\}\n/, '各路报告用自己的产物名，不撞');
  assert.match(jobs['windows-paths'], /^ {4}name: windows-paths$/m, '汇总门沿用必需检查名 windows-paths');
  assert.match(jobs['windows-paths'], /needs: \[filter, windows-paths-matrix\]/);
  assert.match(jobs['windows-paths'], /if: always\(\)/);
});

test('ci.yml：unit (Node 22) 汇总门沿用旧检查名，任一片失败、超时、被取消或缺失都失败；核对哪几片由 filter 的计划给出，轮询逻辑与其他汇总门逐字一致', () => {
  const jobs = jobsOf(read('.github/workflows/ci.yml'));
  assert.match(jobs.unit, /^ {4}name: unit \(Node 22\)$/m);
  assert.match(jobs.unit, /needs: \[filter, unit-matrix\]\n/);
  assert.match(jobs.unit, /if: always\(\)/);
  assert.match(jobs.unit, /EXPECTED_LEGS: \$\{\{ fromJSON\(needs\.filter\.outputs\.plan \|\| '\{\}'\)\.unit_gate \}\}/, '要核对的各片取 filter 的计划（文档类 PR 也是全量四片）');
  assert.match(jobs.unit, /\n {4}permissions:\n {6}contents: read\n {6}actions: read\n/);
  assert.match(jobs.unit, /GATE_PREFIX: unit-shard\n/);
  const gateJobs = parseYaml(read('.github/workflows/ci.yml')).jobs;
  const [cancelScript, script] = gateScripts(gateJobs.unit);
  const tailOf = t => t.slice(t.indexOf('if [ -n "${JOBS_JSON_FILE:-}" ] || [ "${GITHUB_ACTIONS:-}" = true ]; then'));
  assert.equal(tailOf(script), tailOf(gateScripts(gateJobs['windows-paths'])[1]), '调用共用脚本的写法必须与 windows-paths 汇总门逐字一致');
  if (process.platform === 'win32') return;
  const legs = UNIT_LEGS.map(l => `unit-shard (${l.part})`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-unit-gate-'));
  try {
    const run = (env, jobsJson, expected = legs) => {
      const env2 = { ...process.env, GITHUB_ACTIONS: '', JOBS_JSON_FILE: '', GATE_PREFIX: 'unit-shard', EXPECTED_LEGS: expected.join('\n'), ...env };
      if (jobsJson) {
        const f = path.join(tmp, 'jobs.json');
        fs.writeFileSync(f, JSON.stringify({ jobs: jobsJson }));
        env2.JOBS_JSON_FILE = f;
      }
      return spawnSync('bash', ['-c', script], { cwd: REPO, env: env2, encoding: 'utf8' });
    };
    const ok = legs.map((name, i) => ({ id: i + 1, run_attempt: 1, name, status: 'completed', conclusion: 'success' }));
    const mk = (idx, patch) => ok.map((j, i) => (i === idx ? { ...j, ...patch } : j));
    assert.equal(spawnSync('bash', ['-c', cancelScript], { cwd: REPO, encoding: 'utf8' }).status, 1, '取消兜底步骤必须失败');
    assert.equal(run({ UNIT_RESULT: 'success', NEEDS_RESULTS: '["success","success"]' }).status, 0);
    assert.equal(run({ UNIT_RESULT: 'skipped', NEEDS_RESULTS: '["failure","skipped"]' }).status, 1, 'filter 失败、分片被跳过时汇总门必须失败');
    for (const r of ['failure', 'cancelled', 'skipped', '']) {
      assert.equal(run({ UNIT_RESULT: r, NEEDS_RESULTS: JSON.stringify([r]) }).status, 1, `unit-matrix 为 ${r || '空'} 时汇总门必须失败`);
    }
    assert.equal(run({ UNIT_RESULT: 'success', NEEDS_RESULTS: '["success"]' }, ok).status, 0);
    for (const [name, patch] of [['failure', { conclusion: 'failure' }], ['cancelled（超时被取消）', { conclusion: 'cancelled' }], ['skipped', { conclusion: 'skipped' }]]) {
      assert.equal(run({ UNIT_RESULT: 'success', NEEDS_RESULTS: '["success"]' }, mk(2, patch)).status, 1, `任一片 ${name}，即使 needs 报 success 也必须失败`);
    }
    assert.equal(run({ UNIT_RESULT: 'success', NEEDS_RESULTS: '["success"]' }, ok.slice(0, 3)).status, 1, '缺一片必须失败');
    assert.equal(run({ UNIT_RESULT: 'success', NEEDS_RESULTS: '["success"]' }, [...ok, { id: 9, run_attempt: 1, name: 'unit-shard (tests-extra)', status: 'completed', conclusion: 'failure' }]).status, 1, '多出来的 unit-shard 片失败也要拦');
    // PR 只改了 audio 的测试：计划里只有 tests-ci 一片（audio:node 已并入），全量的其余分片不算缺；计划里的片缺了或红了都拦
    const routed = planCi({ domains: ['audio'], testOnly: true }).unit_gate.split('\n');
    assert.deepEqual(routed, ['unit-shard (tests-ci)']);
    const one = [{ id: 1, run_attempt: 1, name: routed[0], status: 'completed', conclusion: 'success' }];
    assert.equal(run({ UNIT_RESULT: 'success', NEEDS_RESULTS: '["success","success"]' }, one, routed).status, 0, '按计划核对：只有一片且成功即通过');
    assert.equal(run({ UNIT_RESULT: 'success', NEEDS_RESULTS: '["success","success"]' }, [], routed).status, 1, '计划里唯一的片缺失必须失败');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 两段式 PR 发版核心安全与结构守卫（供正向校验与负向变异自检共用）
function assertReleaseTwoStageSecurity(text) {
  const doc = parseYaml(text, { strict: true, uniqueKeys: true });
  const jobs = jobsOf(text);
  assert.deepEqual(
    Object.keys(jobs),
    ['guard', 'prepare-pr', 'ci', 'build-for3d-wasm', 'build-r3d', 'release-dry-run', 'publish-release'],
    'release.yml 必须是七个明确分工的 job：guard / prepare-pr / ci / build-for3d-wasm / build-r3d / release-dry-run / publish-release',
  );

  // 1) 全文非注释执行行严禁出现任何向 main 推送提交的命令
  for (const b of runBlocks(text, '.github/workflows/release.yml')) {
    const activeLines = b.text
      .split(/\r?\n/)
      .map(l => l.replace(/(^|\s)#.*$/, '').trim())
      .filter(Boolean);
    for (const line of activeLines) {
      assert.doesNotMatch(
        line,
        /\bgit\s+push\b[^\n]*(?::(?:refs\/heads\/)?main(?:\b|$)|\borigin\s+(?:refs\/heads\/)?main(?:\b|$))/i,
        `release.yml:${b.line} 禁止向 main 推送提交：${line}`,
      );
    }
  }

  // 2) environment: production-release 只能且必须声明在 publish-release 正式发版 job
  const envNameOf = job => (typeof job?.environment === 'string' ? job.environment : job?.environment?.name);
  assert.equal(envNameOf(doc.jobs['publish-release']), 'production-release', 'publish-release 必须显式声明 environment: production-release');
  for (const nonProd of ['guard', 'prepare-pr', 'ci', 'build-for3d-wasm', 'build-r3d', 'release-dry-run']) {
    assert.equal(envNameOf(doc.jobs[nonProd]), undefined, `${nonProd} 不得声明 environment: production-release（确保演练与准备 PR 不触发审批）`);
  }

  // 3) 非正式发版作业严禁触碰 NPM_TOKEN（密钥只存在于 production-release 环境）
  for (const noSecretJob of ['guard', 'prepare-pr', 'ci', 'build-for3d-wasm', 'build-r3d', 'release-dry-run']) {
    assert.doesNotMatch(jobs[noSecretJob], /NPM_TOKEN|NODE_AUTH_TOKEN/, `${noSecretJob} 不得读取或引用 NPM_TOKEN`);
  }
  assert.equal(
    doc.jobs['build-r3d']?.defaults?.run?.shell,
    'bash',
    'build-r3d 作业级必须声明 defaults.run.shell: bash（防止 Windows runner 回归 PowerShell）',
  );

  // 4) guard 必须包含前置 Fail-Fast 校验（分支、本地/远端标签冲突、changelog 切段与散落片段、5 项轻检查、notes 长度、洁净工作区）
  const guardSteps = doc.jobs.guard.steps ?? [];
  const branchStep = guardSteps.find(s => typeof s.run === 'string' && s.run.includes('refs/heads/main'));
  const preflightStep = guardSteps.find(s => s.id === 'preflight');
  assert.ok(branchStep, 'guard 缺分支校验步骤');
  assert.match(branchStep.run, /"\$GITHUB_REF" != "refs\/heads\/main"[\s\S]*exit 2/, 'guard 分支校验必须对非 main 退出 2');
  assert.ok(preflightStep && typeof preflightStep.run === 'string', 'guard 缺 id: preflight 前置 Fail-Fast 校验步骤');
  assert.match(preflightStep.run, /git ls-remote --tags origin "refs\/tags\/v\$ver"/, 'guard 必须校验远端标签冲突');
  assert.match(preflightStep.run, /git rev-parse -q --verify "refs\/tags\/v\$ver"/, 'guard 必须校验本地标签冲突');
  const guardCheckout = (doc.jobs.guard.steps ?? []).find(s => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@'));
  assert.equal(guardCheckout?.with?.['persist-credentials'], false, 'P2-277-1：guard job actions/checkout 必须声明 persist-credentials: false');
  assert.match(preflightStep.run, /http\.https:\/\/github\.com\/\.extraheader/, 'guard ls-remote 必须通过 scoped http.extraheader 显式鉴权以兼容私有仓');
  assert.match(preflightStep.run, /::add-mask::/, 'BE-PR306-P2-1：guard preflight 的 base64 认证头必须调用 ::add-mask:: 脱敏');
  assert.doesNotMatch(preflightStep.run, /\bexport\s+GIT_CONFIG_/, 'BE-PR306-P2-1：guard preflight 禁止 export GIT_CONFIG_* 暴露给后续子进程，须按单命令传参');
  const buildR3dStepsSec = doc.jobs['build-r3d']?.steps ?? [];
  const winDefenderIdx = buildR3dStepsSec.findIndex(s => typeof s.run === 'string' && s.run.includes('Add-MpPreference'));
  const buildR3dCheckoutIdx = buildR3dStepsSec.findIndex(s => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@'));
  assert.ok(winDefenderIdx >= 0 && winDefenderIdx < buildR3dCheckoutIdx, 'build-r3d 必须在 checkout 前为托管 win32-x64 配置 Windows Defender 排除目录');
  assert.equal(buildR3dStepsSec[winDefenderIdx]?.shell, 'pwsh', 'build-r3d Defender 排除步骤必须显式声明 shell: pwsh');
  assert.equal(
    buildR3dStepsSec[winDefenderIdx]?.if,
    "matrix.platform == 'win32-x64' && runner.environment != 'self-hosted'",
    'build-r3d Defender 排除步骤必须仅针对托管 win32-x64 运行器',
  );
  assert.match(buildR3dStepsSec[winDefenderIdx].run, /\$env:RUNNER_TEMP/, 'build-r3d Defender 排除路径必须覆盖 $env:RUNNER_TEMP（r3d-target 与 r3d-stage 所在目录）');
  assert.match(buildR3dStepsSec[winDefenderIdx].run, /\$env:GITHUB_WORKSPACE/, 'build-r3d Defender 排除路径必须覆盖 $env:GITHUB_WORKSPACE');
  assert.match(preflightStep.run, /mode=prepare-pr/, 'guard 检测到未切段或散落片段时必须提示先跑 mode=prepare-pr');
  assert.match(preflightStep.run, /changelog\.mjs check --file CHANGELOG\.md --json/, 'guard 必须校验 changelog.d/ 无未并入片段');
  for (const [label, re] of [
    ['repo-check', /node tools\/repo-check\.mjs\b/],
    ['guard', /node beiming\/kernel\/guard\.mjs\b/],
    ['changelog check', /node tests\/ci\/changelog\.mjs check --file CHANGELOG\.md\b/],
    ['changelog check-release', /node tests\/ci\/changelog\.mjs check-release "v\$version" --file CHANGELOG\.md\b/],
    ['sync-agent-versions --check', /node tools\/sync-agent-versions\.mjs --check\b/],
    ['pack-files --check', /node tools\/pack-files\.mjs --check\b/],
  ]) {
    assert.match(preflightStep.run, re, `guard publish 前置门禁缺少轻检查：${label}`);
  }
  assert.match(preflightStep.run, /changelog\.mjs notes "v\$version"[^\n]*--out out\/release\/notes\.md/, 'guard 必须提前生成 notes.md');
  assert.match(preflightStep.run, /-gt 120000/, 'guard 必须提前校验 notes.md 字符数上限（<= 125000）');
  assert.match(preflightStep.run, /git diff --quiet[\s\S]*git status --porcelain/, 'guard 必须校验工作区零未提交 diff');

  // 5) publish-release 必须在 git tag / gh release create / npm publish 之前校验 NPM_TOKEN 非空，且不改版本、不推 main
  const pubSteps = doc.jobs['publish-release'].steps ?? [];
  const tokenIdx = pubSteps.findIndex(s => s.env?.NODE_AUTH_TOKEN === '${{ secrets.NPM_TOKEN }}' && typeof s.run === 'string' && s.run.includes('缺令牌') && s.run.includes('exit 3'));
  const tagIdx = pubSteps.findIndex(s => typeof s.run === 'string' && s.run.includes('git tag "v$VERSION"'));
  const releaseIdx = pubSteps.findIndex(s => typeof s.run === 'string' && s.run.includes('gh release create'));
  const publishIdx = pubSteps.findIndex(s => typeof s.run === 'string' && s.run.includes('npm publish --provenance'));
  assert.ok(tokenIdx >= 0, 'publish-release 必须校验 production-release 环境的 NPM_TOKEN 非空');
  assert.ok(tagIdx >= 0 && releaseIdx >= 0 && publishIdx >= 0, 'publish-release 缺打标签 / 建 Release / 发 npm 步骤');
  const tagRun = pubSteps[tagIdx].run;
  const assetGatePos = tagRun.indexOf('缺少发布资产');
  assert.ok(assetGatePos >= 0 && assetGatePos < tagRun.indexOf('git tag "v$VERSION"') && assetGatePos < tagRun.indexOf('git push '), 'P2-277-2：发行资产非空检查必须早于 git tag 与 git push');
  assert.match(tagRun, /git push origin "refs\/tags\/v\$VERSION"/, 'P2-277-2：标签推送必须显式使用 refs/tags/ 前缀');
  assert.doesNotMatch(tagRun, /git push origin "v\$VERSION"/, 'P2-277-2：禁止裸标签名推送');
  assert.ok(tokenIdx < tagIdx && tokenIdx < releaseIdx && tokenIdx < publishIdx, 'publish-release 的 NPM_TOKEN 非空校验必须严格早于 git tag / gh release create / npm publish');
  assert.ok(tagIdx <= releaseIdx && releaseIdx < publishIdx, '必须先打标签并建 Draft Release 上传资产转正式，再 npm publish 杜绝 postinstall 404 竞态');
  assert.match(pubSteps[releaseIdx].run, /--draft\b/, '建 Release 必须先以 --draft 上传全部资产');
  assert.match(pubSteps[releaseIdx].run, /gh release edit "v\$VERSION"[^\n]*--draft=false/, '资产上传完成后再将 Release 转为正式公开');
  for (const s of pubSteps) {
    if (typeof s.run === 'string') {
      assert.doesNotMatch(s.run, /\bnpm version\b/, 'publish-release 严禁改写版本号再回推 main');
      assert.doesNotMatch(s.run, /\bgit commit\b/, 'publish-release 严禁产生新提交回推 main');
    }
  }

  // 6) prepare-pr 仅推 release/v* 分支建 PR；release-dry-run 只读零远端写操作
  assert.match(jobs['prepare-pr'], /gh pr create/, 'prepare-pr 必须创建 Release PR');
  assert.match(jobs['prepare-pr'], /refs\/heads\/\$BRANCH/, 'prepare-pr 只能推送独立发版分支');
  assert.doesNotMatch(jobs['prepare-pr'], /npm publish|gh release create/, 'prepare-pr 不得执行对外发版');
  assert.equal(doc.jobs['release-dry-run'].permissions?.contents, 'read', 'release-dry-run 必须保持只读权限');
  assert.doesNotMatch(jobs['release-dry-run'], /\bgit push\b|\bgit tag\b|gh release|npm publish/, 'release-dry-run 不得包含任何远端写操作');

  // 7) 阶段 A/B 发版门禁拆分（防 Stage A 死锁）：
  //    - Stage A（prepare-pr / release-dry-run）不得执行阻断式 check-release（片段合入前尚无 squash #NNN）
  //    - Stage B（publish-release）必须执行 check-release "v$VERSION"，位于 id: version 之后且显式绑定 env.VERSION
  //    - 全文任意调用 check-release "v$VERSION" 的步骤均必须显式绑定 env.VERSION（set -u 下避免 VERSION: unbound variable）
  const activeRunOf = step => (typeof step?.run === 'string'
    ? step.run.split(/\r?\n/).map(l => l.replace(/(^|\s)#.*$/, '').trim()).filter(Boolean).join('\n')
    : '');
  for (const stageAJob of ['prepare-pr', 'release-dry-run']) {
    for (const step of doc.jobs[stageAJob]?.steps ?? []) {
      assert.doesNotMatch(
        activeRunOf(step),
        /\bchangelog\.mjs\s+check-release\b/,
        `${stageAJob}（阶段 A）不得执行阻断式 check-release（步骤：${step.name}）`,
      );
    }
  }
  const pubCheckSteps = pubSteps
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => /\bchangelog\.mjs\s+check-release\s+"v\$VERSION"/.test(activeRunOf(s)));
  const pubVersionIdx = pubSteps.findIndex(s => s.id === 'version');
  assert.ok(pubVersionIdx >= 0, 'publish-release 缺少 id: version 步骤');
  assert.ok(pubCheckSteps.length >= 1, 'publish-release（阶段 B）缺少 check-release "v$VERSION" 一致性校验步骤');
  for (const { s, idx } of pubCheckSteps) {
    assert.ok(idx > pubVersionIdx, `publish-release 的 check-release 步骤（${s.name}）必须位于 id: version 步骤之后`);
    assert.equal(
      s.env?.VERSION,
      '${{ steps.version.outputs.version }}',
      `publish-release 的 check-release 步骤（${s.name}）必须显式绑定 env.VERSION: \${{ steps.version.outputs.version }}`,
    );
  }
  for (const [jobName, jobObj] of Object.entries(doc.jobs ?? {})) {
    for (const step of jobObj?.steps ?? []) {
      if (/\bchangelog\.mjs\s+check-release\s+"v\$VERSION"/.test(activeRunOf(step))) {
        assert.equal(
          step.env?.VERSION,
          '${{ steps.version.outputs.version }}',
          `${jobName} 的 check-release 步骤（${step.name}）必须显式绑定 env.VERSION: \${{ steps.version.outputs.version }}`,
        );
      }
    }
  }

  return { doc, jobs };
}

test('release.yml：两段式 PR 发版与 production-release 环境审批门控、guard 无密钥 Fail-Fast、保留双构建与 FFmpeg 锁定及原生打包闭环', async () => {
  const text = read('.github/workflows/release.yml');
  const { doc: releaseDoc, jobs } = assertReleaseTwoStageSecurity(text);
  assert.doesNotMatch(text, /\n {2}push:|tags:|pull_request/, '只能手动触发');
  assert.match(text, /workflow_dispatch:/);
  assert.match(text, /mode:\n(?: {8}.*\n)*? {8}options: \[dry-run, prepare-pr, publish\]\n {8}default: dry-run/, '默认模式必须是 dry-run 防误点');
  assert.match(text, /bump:\n(?: {8}.*\n)*? {8}options: \[prerelease, patch, minor, major, current\]/);
  assert.match(text, /rebuild_r3d:\n(?: {8}.*\n)*? {8}default: false/, '支持强制重编原生运行时，默认按源码树与清单自动判定');
  assert.match(jobs.ci, /uses: \.\/\.github\/workflows\/ci\.yml/);
  assert.match(jobs.ci, /if: inputs\.mode != 'prepare-pr'/, 'prepare-pr 不触发耗时全量 CI，快速出 PR');
  assert.match(jobs.ci, /permissions:\n {6}contents: read\n {6}actions: read/, 'release.yml 调用 ci.yml 时需透传只读 actions: read 供汇总门核对矩阵各路');
  assert.match(text, /^permissions:\n {2}contents: read$/m);
  const writers = Object.entries(jobs).filter(([, v]) => /contents: write/.test(v)).map(([k]) => k);
  assert.deepEqual(writers, ['prepare-pr', 'publish-release'], '仅 prepare-pr（推 release/v* 建 PR）与 publish-release（打标建 Release）有写权限');
  assert.equal(releaseDoc.jobs['prepare-pr'].permissions?.['pull-requests'], 'write', 'prepare-pr 需要 pull-requests: write 创建或更新 Release PR');
  assert.equal(releaseDoc.jobs['publish-release'].permissions?.['id-token'], 'write', 'publish-release 需要 id-token: write 生成 npm provenance');
  for (const [k, job] of Object.entries(releaseDoc.jobs)) {
    if (k === 'ci') continue;
    assert.match(String(job['timeout-minutes']), /^\d+$/, `${k} 必须声明 timeout-minutes`);
  }

  // guard 判定 need_r3d_build，全流水线锁定同一 github.sha 避免审批等待期漂移
  assert.match(jobs.guard, /node tools\/ci\/package-native-release\.mjs check-needed/);
  assert.match(jobs.ci, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(jobs['build-r3d'], /platform: darwin-arm64\n\s+runs_on: '\["macos-26"\]'/);
  assert.match(jobs['build-r3d'], /xcodebuild -downloadComponent MetalToolchain/);
  assert.match(jobs.ci, /needs: guard/);
  // beiming-for3D WASM 独立构建与烟测（prepare-pr 跳过）
  assert.match(jobs['build-for3d-wasm'], /needs: guard/);
  assert.match(jobs['build-for3d-wasm'], /if: inputs\.mode != 'prepare-pr'/);
  assert.match(jobs['build-for3d-wasm'], /npm run for3d:build:wasm/);
  assert.match(jobs['build-for3d-wasm'], /npm run for3d:test/);
  assert.match(jobs['build-for3d-wasm'], /node tests\/for3d\/smoke\.mjs/);
  assert.match(jobs['build-for3d-wasm'], /name: for3d-wasm/);
  // 三平台原生运行时构建矩阵（darwin-arm64 / linux-x64 / win32-x64；prepare-pr 跳过）
  assert.match(jobs['build-r3d'], /needs: guard/);
  assert.match(jobs['build-r3d'], /if: inputs\.mode != 'prepare-pr' && needs\.guard\.outputs\.need_r3d_build == 'true'/);
  for (const plat of ['darwin-arm64', 'linux-x64', 'win32-x64']) {
    assert.match(jobs['build-r3d'], new RegExp(`platform: ${plat}`), `build-r3d 缺少平台 ${plat}`);
  }
  assert.match(jobs['build-r3d'], /node tools\/ci\/package-native-release\.mjs pack/);
  assert.match(jobs['build-r3d'], /--profile dist/);
  assert.match(jobs['build-r3d'], /CARGO_TARGET_DIR: \$\{\{ runner\.temp \}\}\/r3d-target/);
  assert.match(jobs['build-r3d'], /workspaces: packages\/r3d -> \$\{\{ steps\.prep\.outputs\.rust_cache_target \}\}/);
  assert.doesNotMatch(jobs['build-r3d'], /workspaces: packages\/r3d -> \$\{\{ runner\.temp \}\}/, 'Swatinem/rust-cache 内部使用 path.join，禁止向 workspaces 传入绝对路径');
  assert.match(jobs['build-r3d'], /prefix-key: r3d-v3-\$\{\{ matrix\.platform \}\}/);
  assert.match(jobs['build-r3d'], /cache-on-failure: true/);
  assert.match(jobs['build-r3d'], /cargo build --release --locked --lib[\s\S]*--manifest-path engine\/bundle\/Cargo\.toml/);
  assert.match(jobs['build-r3d'], /cargo build --profile dist --locked --lib[\s\S]*-p beiming-r3d-cli --no-default-features/);
  assert.match(jobs['build-r3d'], /--target-dir "\$CARGO_TARGET_DIR"/);
  assert.equal(releaseDoc.jobs['build-r3d']['timeout-minutes'], 90, 'build-r3d 须保留 90 分钟时限（不放宽超时）');
  assert.equal(releaseDoc.jobs['build-r3d'].env, undefined, 'build-r3d 作业级 env 不得定义引用 runner.temp 的 CARGO_TARGET_DIR');
  const buildR3dSteps = releaseDoc.jobs['build-r3d'].steps;
  const bundleIdx = buildR3dSteps.findIndex(s => typeof s.run === 'string' && s.run.includes('engine/bundle/Cargo.toml'));
  const cliLibIdx = buildR3dSteps.findIndex(s => typeof s.run === 'string' && s.run.includes('-p beiming-r3d-cli --no-default-features'));
  const packIdx = buildR3dSteps.findIndex(s => typeof s.run === 'string' && s.run.includes('package-native-release.mjs pack'));
  assert.ok(bundleIdx >= 0 && cliLibIdx > bundleIdx && packIdx > cliLibIdx, 'build-r3d 须按 bundle 预编译 → beiming-r3d-cli 库预编译 → pack 顺序执行');
  const bundleStep = buildR3dSteps[bundleIdx];
  const cliLibStep = buildR3dSteps[cliLibIdx];
  const packStep = buildR3dSteps[packIdx];
  assert.match(cliLibStep.run, /unset BEIMING_R3D_BUNDLE_SKIP BEIMING_R3D_HOME/, 'cli 库预编译须与 runtime.mjs buildCargoEnv 保持一致的环境变量清理');
  assert.equal(bundleStep?.env?.CARGO_TARGET_DIR, '${{ runner.temp }}/r3d-target');
  assert.equal(bundleStep?.env?.CARGO_PROFILE_RELEASE_DEBUG, '0', 'bundle 预编译须关闭会被剥离的调试信息');
  assert.equal(bundleStep?.env?.CARGO_PROFILE_RELEASE_STRIP, 'none', 'bundle 预编译须显式禁用 rustc 自动 strip');
  for (const [label, step] of [['cli 库预编译', cliLibStep], ['打包步骤', packStep]]) {
    assert.equal(step?.env?.CARGO_TARGET_DIR, '${{ runner.temp }}/r3d-target', `${label}的 CARGO_TARGET_DIR 必须下沉到 step 级 env`);
    assert.equal(step?.env?.CARGO_PROFILE_RELEASE_DEBUG, '0', `${label}须关闭嵌套 bundle release 调试信息以保持 Cargo 指纹一致`);
    assert.equal(step?.env?.CARGO_PROFILE_RELEASE_STRIP, 'none', `${label}须与 bundle 预编译保持一致的 release strip=none`);
    assert.equal(step?.env?.CARGO_PROFILE_DIST_DEBUG, '0', `${label}须关闭会被 strip/删 pdb/dsymutil 丢弃的 dist line-tables-only 调试信息`);
    assert.equal(step?.env?.CARGO_PROFILE_DIST_STRIP, 'none', `${label}须显式设置 dist strip=none，防止 debug=0 触发 rustc 自动剥离破坏 macOS allow-jit 签名`);
  }

  // release-dry-run 与 publish-release 汇总依赖四路；build-r3d 在 need_r3d_build == 'false' 时允许 skipped
  for (const finalJob of ['release-dry-run', 'publish-release']) {
    assert.match(jobs[finalJob], /needs: \[guard, ci, build-for3d-wasm, build-r3d\]/);
    assert.match(jobs[finalJob], /!cancelled\(\)/);
    assert.match(jobs[finalJob], /needs\.guard\.outputs\.need_r3d_build == 'false' && needs\.build-r3d\.result == 'skipped'/);
    assert.doesNotMatch(jobs[finalJob], /apt-get install[^\n]*\bffmpeg\b/, `${finalJob} 不用系统软件源里的 ffmpeg`);
    assert.match(jobs[finalJob], /node tools\/ci\/package-native-release\.mjs assemble/);
    assert.match(jobs[finalJob], /sha256sum -c SHA256SUMS/);
    assert.match(jobs[finalJob], /node --test tests\/ci\/changelog\.test\.mjs tests\/tools\/sync-agent-versions\.test\.mjs/);
    assert.match(jobs[finalJob], /smoke-packed-packages\.mjs --install/);
    assert.match(jobs[finalJob], /changelog\.mjs notes "v\$VERSION" --file CHANGELOG\.md --package package\.json/);
  }
  assert.match(jobs['release-dry-run'], /inputs\.mode == 'dry-run'/);
  assert.match(jobs['publish-release'], /inputs\.mode == 'publish'/);
  assert.match(jobs['release-dry-run'], /echo "::warning title=更新说明太长/, '演练时更新说明超长仅告警，不挡打包冒烟');

  // 出片冒烟用和 ci.yml 同一个锁定的 FFmpeg（系统软件源的版本不到 D09 的要求）
  const ci = read('.github/workflows/ci.yml');
  for (const key of ['FFMPEG_URL', 'FFMPEG_SHA256']) {
    const pick = (src) => src.match(new RegExp(`^ {2}${key}: (\\S+)$`, 'm'))?.[1];
    assert.ok(pick(text), `release.yml 缺 ${key}`);
    assert.equal(pick(text), pick(ci), `release.yml 的 ${key} 要和 ci.yml 一致`);
  }

  // 令牌只经环境变量交给 npm，绝不打印
  assert.match(jobs['publish-release'], /NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/);
  assert.doesNotMatch(text, /echo[^\n]*(?:\$\{?(?:NPM_TOKEN|NODE_AUTH_TOKEN)|secrets\.)/, '不打印令牌的值');
  assert.match(jobs['publish-release'], /npm pkg delete private/);

  // 行为验证：tools/ci/package-native-release.mjs 的 pack → assemble → check-needed → SHA256SUMS 端到端闭环
  const pkgHelper = await import('../../tools/ci/package-native-release.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-native-rel-'));
  try {
    const lock = JSON.parse(read('engine/native/runtime.lock.json'));
    const metaRoot = path.join(tmp, 'meta');
    const assetsDir = path.join(tmp, 'assets');
    const sumsPath = path.join(assetsDir, 'SHA256SUMS');
    const manifestCopy = path.join(tmp, 'runtime-release.json');
    fs.copyFileSync(path.join(REPO, 'engine/native/runtime-release.json'), manifestCopy);
    const platBins = [
      ['darwin-arm64', 'beiming-r3d', 'libbeiming_r3d_bundle.dylib'],
      ['linux-x64', 'beiming-r3d', 'libbeiming_r3d_bundle.so'],
      ['win32-x64', 'beiming-r3d.exe', 'beiming_r3d_bundle.dll'],
    ];
    for (const [plat, binName, libName] of platBins) {
      const stage = path.join(tmp, `stage-${plat}`);
      fs.mkdirSync(path.join(stage, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(stage, 'share', 'beiming_r3d', 'sdk', 'r3d', 'node_modules', 'typescript'), { recursive: true });
      fs.mkdirSync(path.join(stage, 'share', 'beiming_r3d', 'sdk', 'react', 'js', 'src'), { recursive: true });
      fs.mkdirSync(path.join(stage, 'share', 'beiming_r3d', 'engine', 'cli', 'template'), { recursive: true });
      fs.writeFileSync(path.join(stage, 'bin', binName), `fake-bin-${plat}\n`);
      fs.writeFileSync(path.join(stage, 'bin', libName), `fake-lib-${plat}\n`);
      if (plat === 'win32-x64') fs.writeFileSync(path.join(stage, 'bin', 'beiming-r3d.pdb'), 'debug-symbols');
      fs.writeFileSync(path.join(stage, 'share', 'beiming_r3d', 'VERSION'), `${lock.version}\n`);
      fs.writeFileSync(path.join(stage, 'share', 'beiming_r3d', 'sdk', 'r3d', 'node_modules', 'typescript', 'big.js'), 'prune-me');
      fs.writeFileSync(path.join(stage, 'share', 'beiming_r3d', 'sdk', 'react', 'js', 'src', 'entry.tsx'), 'export {};\n');
      fs.writeFileSync(path.join(stage, 'share', 'beiming_r3d', 'engine', 'cli', 'template', 'theme.css'), 'body{}\n');
      fs.writeFileSync(path.join(stage, '.beiming-runtime.json'), JSON.stringify({ sourceTree: lock.sourceTree, binaryName: lock.binaryName, sourceDir: lock.sourceDir }));
      const outPlatDir = path.join(metaRoot, `r3d-dist-${plat}`);
      const packed = await pkgHelper.packNativeRelease({
        root: REPO,
        outDir: outPlatDir,
        platform: plat,
        fromDir: stage,
        skipStrip: true,
      });
      assert.equal(packed.meta.platform, plat);
      assert.ok(packed.meta.archives.zst.sha256 && packed.meta.archives.gz.sha256);
      const zstHead = fs.readFileSync(path.join(outPlatDir, packed.meta.archives.zst.file)).subarray(0, 4).toString('hex');
      assert.equal(zstHead, '28b52ffd', `${plat} .tar.zst 须具合法 ZSTD 魔数`);
      if (plat === 'win32-x64') {
        assert.ok(packed.meta.archives.zip.sha256);
        const zipPath = path.join(outPlatDir, packed.meta.archives.zip.file);
        const zipHead = fs.readFileSync(zipPath).subarray(0, 4).toString('hex');
        assert.equal(zipHead, '504b0304', 'win32-x64 .zip 前 4 字节必须是合法 ZIP 魔数 504b0304（防 GNU tar 静默产出伪 zip）');
        assert.equal(pkgHelper.hasZipMagic(zipPath), true);
      }
    }
    // 回归 B3：PATH 无 zstd 时，hasProgram 捕获 ENOENT 并回退到 Node 内置 zlib.createZstdCompress 成功产出合法 .tar.zst
    const darwinStage = path.join(tmp, 'stage-darwin-arm64');
    const noZstdOut = path.join(tmp, 'no-zstd-out');
    const realTar = process.platform !== 'win32' ? ['/usr/bin/tar', '/bin/tar'].find(p => fs.existsSync(p)) : null;
    let noZstdEnv = { ...process.env };
    if (realTar) {
      const noZstdBin = path.join(tmp, 'no-zstd-bin');
      fs.mkdirSync(noZstdBin, { recursive: true });
      fs.symlinkSync(realTar, path.join(noZstdBin, 'tar'));
      noZstdEnv = { ...process.env, PATH: noZstdBin };
    }
    const noZstdPacked = await pkgHelper.packNativeRelease({
      root: REPO,
      outDir: noZstdOut,
      platform: 'darwin-arm64',
      fromDir: darwinStage,
      skipStrip: true,
      env: noZstdEnv,
      ...(realTar ? {} : {
        run: (cmd, args, opts) => {
          if (cmd === 'zstd') throw Object.assign(new Error('找不到 zstd'), { code: 'ENOENT' });
          return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
        },
      }),
    });
    const noZstdFile = path.join(noZstdOut, noZstdPacked.meta.archives.zst.file);
    assert.equal(fs.readFileSync(noZstdFile).subarray(0, 4).toString('hex'), '28b52ffd', '无 zstd PATH 下应回退 Node 内置 zstd 产出合法 .tar.zst');

    // 回归 B4：Windows 优先选用 System32\tar.exe；tar -a 静默写出非 ZIP 魔数时必须删掉伪文件并回退 Compress-Archive
    const mockWinRoot = path.join(tmp, 'mock-win');
    fs.mkdirSync(path.join(mockWinRoot, 'System32'), { recursive: true });
    const mockWinTar = path.join(mockWinRoot, 'System32', 'tar.exe');
    fs.writeFileSync(mockWinTar, 'stub');
    assert.equal(pkgHelper.tarBin('win32', { SystemRoot: mockWinRoot }), mockWinTar, 'win32 应优先解析 System32\\tar.exe');
    const fallbackZip = path.join(tmp, 'fallback.zip');
    const seenCmds = [];
    pkgHelper.createZipArchive(darwinStage, fallbackZip, (cmd, args) => {
      seenCmds.push(cmd);
      if (cmd.endsWith('tar.exe') || cmd === 'tar') {
        const outIdx = args.indexOf('-cf') + 1;
        fs.writeFileSync(args[outIdx], Buffer.from('not-a-zip-tar-header'));
        return { status: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'powershell') {
        fs.writeFileSync(fallbackZip, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]));
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected' };
    }, 'win32', { SystemRoot: mockWinRoot });
    assert.deepEqual(seenCmds, [mockWinTar, 'powershell'], 'GNU tar 静默产出非 ZIP 时必须丢弃并回退 Compress-Archive');
    assert.equal(pkgHelper.hasZipMagic(fallbackZip), true);
    const fakeWasm = path.join(tmp, 'beiming-for3d.wasm');
    fs.writeFileSync(fakeWasm, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    const assembled = await pkgHelper.assembleReleaseManifest({
      root: REPO,
      metaDir: metaRoot,
      releaseTag: 'v2.1.0',
      repo: 'zz8011/beiming-engine',
      manifestPath: manifestCopy,
      lockPath: path.join(REPO, 'engine/native/runtime.lock.json'),
      assetsDir,
      sha256sumsPath: sumsPath,
      extraFiles: [`${fakeWasm}:beiming-for3d-v2.1.0.wasm`],
    });
    assert.equal(assembled.releaseTag, 'v2.1.0');
    assert.equal(assembled.assets.length, 8, '三平台 7 个归档（2+2+3）+ 1 个 beiming-for3D WASM 共 8 项资产');
    const updatedManifest = JSON.parse(fs.readFileSync(manifestCopy, 'utf8'));
    assert.equal(pkgHelper.isReleaseManifestReady(updatedManifest, lock.sourceTree), true);
    const checkNoRebuild = await pkgHelper.checkBuildNeeded({ root: REPO, manifestPath: manifestCopy, rebuild: false });
    assert.equal(checkNoRebuild.needBuild, false, '三平台已就绪且 sourceTree 匹配时默认跳过重编');
    const checkForce = await pkgHelper.checkBuildNeeded({ root: REPO, manifestPath: manifestCopy, rebuild: true });
    assert.equal(checkForce.needBuild, true, '显式 rebuild_r3d=true 时强制重编');
    const sumsLines = fs.readFileSync(sumsPath, 'utf8').trim().split('\n');
    assert.equal(sumsLines.length, 8);
    assert.ok(sumsLines.some(l => l.endsWith('  beiming-for3d-v2.1.0.wasm')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('release.yml：npm 上已经有这一版就不再发，查不到官方源也不发', async () => {
  const text = read('.github/workflows/release.yml');
  assert.match(text, /not-on-npm\.mjs "\$version"\n +assert_publish_tag_reusable "\$version"/, '要在复用标签之前先查 npm');
  assert.match(text, /not-on-npm\.mjs "\$VERSION"[^\n]*\n(?:(?!not-on-npm)[\s\S])*git tag "v\$VERSION"(?:(?!not-on-npm)[\s\S])*gh release upload/, '前一次刚发完时开头那次还查不到，打标签、覆盖附件之前要再查一次');
  if (process.platform === 'win32') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-on-npm-'));
  try {
    const code = (npm, version = '9.9.9') => {
      fs.writeFileSync(path.join(dir, 'npm'), `#!/bin/bash\n${npm}\n`, { mode: 0o755 });
      return spawnSync(process.execPath, [path.join(REPO, 'tools/ci/not-on-npm.mjs'), version], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` } }).status;
    };
    assert.equal(code('echo 9.9.9'), 4, '已经上架');
    assert.equal(code('echo "npm error code E404" >&2; exit 1'), 0, '没有这一版');
    assert.equal(code('true'), 0, '旧版 npm 查不到时什么都不打印');
    assert.equal(code('echo "npm error network timeout" >&2; exit 1'), 3, '官方源连不上');
    assert.equal(code('echo "npm error code E404" >&2; exit 1', ''), 2, '没给版本号不能当成没上架');
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('release.yml：两段式安全守卫负向变异自检（直推 main / 漏挂或误挂 production-release / guard 读密钥 / 令牌校验滞后均必红）', () => {
  const base = read('.github/workflows/release.yml');
  assertReleaseTwoStageSecurity(base);

  // 1) 在 publish-release 中注入 git push origin HEAD:main → 必红
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace('git tag "v$VERSION"', 'git push origin HEAD:main\n          git tag "v$VERSION"')),
    /禁止向 main 推送提交/,
  );
  // 2) 在 prepare-pr 中注入 git push origin main → 必红
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace('git push origin "HEAD:refs/heads/$BRANCH"', 'git push origin main')),
    /禁止向 main 推送提交/,
  );
  // 3) 去掉 publish-release 的 environment: production-release → 必红
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace('    environment: production-release\n', '')),
    /必须显式声明 environment: production-release/,
  );
  // 4) 误给 release-dry-run 挂上 environment: production-release → 必红
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace(
      '  release-dry-run:\n',
      '  release-dry-run:\n    environment: production-release\n',
    )),
    /release-dry-run 不得声明 environment: production-release/,
  );
  // 5) 误给 prepare-pr 挂上 environment: production-release → 必红
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace(
      '  prepare-pr:\n',
      '  prepare-pr:\n    environment: production-release\n',
    )),
    /prepare-pr 不得声明 environment: production-release/,
  );
  // 6) 在 guard / ci / build-for3d-wasm / build-r3d 中误读 secrets.NPM_TOKEN → 必红
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace(
      '          BUMP: ${{ inputs.bump }}\n',
      '          BUMP: ${{ inputs.bump }}\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}\n',
    )),
    /guard 不得读取或引用 NPM_TOKEN/,
  );
  for (const [jobName, anchor] of [
    ['ci', '    uses: ./.github/workflows/ci.yml\n'],
    ['build-for3d-wasm', '    timeout-minutes: 25\n'],
    ['build-r3d', '    timeout-minutes: 90\n'],
  ]) {
    assert.throws(
      () => assertReleaseTwoStageSecurity(base.replace(
        anchor,
        `${anchor}    env:\n      NODE_AUTH_TOKEN: \${{ secrets.NPM_TOKEN }}\n`,
      )),
      new RegExp(`${jobName} 不得读取或引用 NPM_TOKEN`),
    );
  }
  // 6b) build-r3d 作业级 defaults.run.shell 偏离 bash → 必红
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace(
      '    defaults:\n      run:\n        shell: bash\n',
      '    defaults:\n      run:\n        shell: pwsh\n',
    )),
    /build-r3d 作业级必须声明 defaults\.run\.shell: bash/,
  );
  // 7) 去掉 guard 中对 changelog.d/ 散落片段的检查 → 必红
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace('changelog.mjs check --file CHANGELOG.md --json', 'true')),
    /guard 必须校验 changelog\.d\/ 无未并入片段/,
  );
  // 8) 把 publish-release 的 NPM_TOKEN 校验挪到打标签之后 → 必红
  const tokenStepRe = / {6}- name: 校验 production-release 环境 NPM_TOKEN 非空\n[\s\S]*? {10}fi\n/;
  const tokenBlock = tokenStepRe.exec(base)?.[0];
  assert.ok(tokenBlock, '应能定位 publish-release 的 NPM_TOKEN 校验步骤');
  const movedAfterTag = base
    .replace(tokenBlock, '')
    .replace(
      '      - name: 发到 npm（Release 资产已就绪，杜绝 postinstall 404 竞态）\n',
      `${tokenBlock}      - name: 发到 npm（Release 资产已就绪，杜绝 postinstall 404 竞态）\n`,
    );
  assert.throws(
    () => assertReleaseTwoStageSecurity(movedAfterTag),
    /NPM_TOKEN 非空校验必须严格早于 git tag/,
  );
  // 9) BE-PR306-P2-1 负向变异：移除 ::add-mask:: 或退回 export GIT_CONFIG_* → 必红
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replaceAll('::add-mask::', '::debug::')),
    /::add-mask::/,
    '去掉 preflight 认证头 ::add-mask:: 必红',
  );
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace('auth_header=""', 'export GIT_CONFIG_COUNT=1\n          auth_header=""')),
    /禁止 export GIT_CONFIG_\*/,
    '退回 export GIT_CONFIG_* 必红',
  );
  // 10) build-r3d win32-x64 Defender 排除负向变异：移除步骤或漏掉 $env:RUNNER_TEMP → 必红
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace('Add-MpPreference', 'Write-Output')),
    /Windows Defender 排除目录/,
    '移除 build-r3d Defender 排除必红',
  );
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace('$env:RUNNER_TEMP, ', '')),
    /\$env:RUNNER_TEMP/,
    'build-r3d Defender 排除漏掉 $env:RUNNER_TEMP 必红',
  );
  // 11) item:2863 负向变异：
  //     - Stage B（publish-release）删 env.VERSION / 写错 step output / 删 check-release → 必红
  //     - Stage A（prepare-pr / release-dry-run）重新注入阻断式 check-release → 必红
  const pubMarker = '      - name: 版本与发版一致性检查（整套 CI 已由 ci 在 main 同一提交上跑过）\n';
  const pubMarkerIdx = base.indexOf(pubMarker);
  assert.ok(pubMarkerIdx >= 0, '应能定位 publish-release 的 check-release 锚点');
  const envBlock = '        env:\n          VERSION: ${{ steps.version.outputs.version }}\n';
  const envIdx = base.indexOf(envBlock, pubMarkerIdx);
  assert.ok(envIdx >= 0, '应能定位 publish-release 的 check-release env.VERSION 块');
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.slice(0, envIdx) + base.slice(envIdx + envBlock.length)),
    /publish-release 的 check-release 步骤.*必须显式绑定 env\.VERSION/,
    '删除 publish-release 的 check-release env.VERSION 必红',
  );
  assert.throws(
    () => assertReleaseTwoStageSecurity(
      base.slice(0, envIdx)
      + '        env:\n          VERSION: ${{ steps.wrong.outputs.version }}\n'
      + base.slice(envIdx + envBlock.length),
    ),
    /publish-release 的 check-release 步骤.*必须显式绑定 env\.VERSION/,
    'publish-release 的 check-release env.VERSION 引用错误 step output 必红',
  );
  const pubCheckLine = '          node tests/ci/changelog.mjs check-release "v$VERSION" --file CHANGELOG.md\n';
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace(pubCheckLine, '')),
    /publish-release（阶段 B）缺少 check-release "v\$VERSION" 一致性校验步骤/,
    '删除 publish-release 的 check-release 必红',
  );
  for (const [stageAJob, marker] of [
    ['prepare-pr', '# 阶段 A 不跑阻断式 check-release：'],
    ['release-dry-run', '# 阶段 A 演练不跑阻断式 check-release：'],
  ]) {
    const idx = base.indexOf(marker);
    assert.ok(idx >= 0, `应能定位 ${stageAJob} 的阶段 A 注释锚点`);
    const lineEnd = base.indexOf('\n', idx);
    const reinjected = base.slice(0, lineEnd + 1) + pubCheckLine + base.slice(lineEnd + 1);
    assert.throws(
      () => assertReleaseTwoStageSecurity(reinjected),
      new RegExp(`${stageAJob}（阶段 A）不得执行阻断式 check-release`),
      `在 ${stageAJob} 重新注入 check-release 必红`,
    );
  }
});

// GitHub 的 git 接口只认 basic（x-access-token:令牌 的 base64），别的写法（如 bearer）一律当凭据错误。
// release.yml 只能在 main 上跑，下面的实跑用的又是本地远端，写错了合并前没有任何一步会红，所以按写法拦
test('workflows：给 git 配 extraheader 认证头只许 basic + x-access-token 这一种写法', () => {
  const PROVEN = /^basic \$\(printf 'x-access-token:%s' "\$\w+" \| base64 \| tr -d '\\n'\)/;
  let seen = 0;
  for (const name of fs.readdirSync(path.join(REPO, '.github/workflows'))) {
    const rel = `.github/workflows/${name}`;
    for (const block of runBlocks(read(rel), rel)) {
      if (!block.text.includes('extraheader')) continue;
      for (const m of block.text.matchAll(/AUTHORIZATION:\s*(.*)/gi)) {
        seen++;
        assert.match(
          m[1],
          PROVEN,
          `${rel} 第 ${block.line} 行起的 run 给 git 配的认证头不是约定写法：GitHub 会拒绝并报 could not read Username。` +
            `改成 AUTHORIZATION: basic $(printf 'x-access-token:%s' "$令牌变量" | base64 | tr -d '\\n')`,
        );
      }
    }
  }
  assert.ok(seen >= 2, `应至少扫到 ci.yml 与 release.yml 各一处认证头，实际 ${seen} 处：扫描条件失效`);
});

test('release.yml：guard 前置 Fail-Fast 与 publish-release 令牌门禁实跑（正向放行 + 8 项负向 Fail-Closed 必红）', () => {
  if (process.platform === 'win32') return;
  const doc = parseYaml(read('.github/workflows/release.yml'), { strict: true, uniqueKeys: true });
  const branchScript = doc.jobs.guard.steps.find(s => typeof s.run === 'string' && s.run.includes('refs/heads/main'))?.run;
  const preflightScript = doc.jobs.guard.steps.find(s => s.id === 'preflight')?.run;
  const tokenScript = doc.jobs['publish-release'].steps.find(s => s.id === 'check-token')?.run;
  assert.ok(branchScript && preflightScript && tokenScript, '缺少 guard 分支校验 / preflight / publish-release check-token 脚本');

  // 负向 1：非 main 分支在 guard 第一步即退出 2
  const rBadRef = spawnSync('bash', ['-c', branchScript], {
    env: { ...process.env, GITHUB_REF: 'refs/heads/feat/not-main' },
    encoding: 'utf8',
  });
  assert.equal(rBadRef.status, 2, `非 main 分支必须退出 2：${rBadRef.stdout} ${rBadRef.stderr}`);
  assert.match(rBadRef.stdout + rBadRef.stderr, /::error title=只从 main 发::/);

  // 负向 2 + 正向：publish-release 令牌门禁（空令牌退出 3，非空退出 0）
  const rNoToken = spawnSync('bash', ['-c', tokenScript], {
    env: { ...process.env, NODE_AUTH_TOKEN: '' },
    encoding: 'utf8',
  });
  assert.equal(rNoToken.status, 3, `空 NPM_TOKEN 必须退出 3：${rNoToken.stdout} ${rNoToken.stderr}`);
  assert.match(rNoToken.stdout + rNoToken.stderr, /::error title=缺令牌::/);
  const rOkToken = spawnSync('bash', ['-c', tokenScript], {
    env: { ...process.env, NODE_AUTH_TOKEN: 'npm_mock_valid_token' },
    encoding: 'utf8',
  });
  assert.equal(rOkToken.status, 0, `非空 NPM_TOKEN 应放行：${rOkToken.stdout} ${rOkToken.stderr}`);

  // 搭建隔离临时 git 仓库 + 裸远端 origin，使用真实 tests/ci/changelog.mjs 实跑 guard preflight
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-release-guard-'));
  try {
    const bare = path.join(tmp, 'origin.git');
    const repo = path.join(tmp, 'work');
    const runnerTemp = path.join(tmp, 'runner-temp');
    fs.mkdirSync(bare, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(runnerTemp, { recursive: true });

    const git = (cwd, args) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
      return r.stdout.trim();
    };
    git(bare, ['init', '--bare', '-q']);
    git(repo, ['init', '-b', 'main', '-q']);
    git(repo, ['config', 'user.name', 'test-bot']);
    git(repo, ['config', 'user.email', 'test-bot@example.invalid']);
    git(repo, ['remote', 'add', 'origin', bare]);

    // 先建立基线提交与上一版标签 v2.0.0，供 guard publish 实跑 check-release
    fs.writeFileSync(path.join(repo, '.gitignore'), 'out/\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-q', '-m', 'base release v2.0.0']);
    git(repo, ['tag', 'v2.0.0']);

    // 写入最小仓库结构：package.json、CHANGELOG.md、真实 changelog.mjs 桥接入口与 4 个轻量 stub
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'beiming-release-guard-test', version: '2.1.0', type: 'module' }, null, 2) + '\n');
    const validChangelog = [
      '# 更新日志',
      '',
      '## [Unreleased]',
      '',
      '## [2.1.0] - 2026-12-20',
      '',
      '### Changed',
      '',
      '- 两段式 PR 发版改造。',
      '',
      '[Unreleased]: https://example.invalid/compare/v2.1.0...HEAD',
      '[2.1.0]: https://example.invalid/releases/tag/v2.1.0',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), validChangelog);
    fs.mkdirSync(path.join(repo, 'changelog.d'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'changelog.d', 'README.md'), '# fragments\n');
    for (const segs of [
      ['tools', 'repo-check.mjs'],
      ['beiming', 'kernel', 'guard.mjs'],
      ['tools', 'sync-agent-versions.mjs'],
      ['tools', 'pack-files.mjs'],
    ]) {
      const target = path.join(repo, ...segs);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'process.exit(0);\n');
    }
    fs.mkdirSync(path.join(repo, 'tools', 'ci'));
    fs.copyFileSync(path.join(REPO, 'tools/ci/not-on-npm.mjs'), path.join(repo, 'tools/ci/not-on-npm.mjs'));
    fs.mkdirSync(path.join(repo, 'tests', 'ci'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'tests', 'ci', 'changelog.mjs'),
      `import { main } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'tests/ci/changelog.mjs')).href)};\nprocess.exitCode = main();\n`,
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'init release guard fixture']);
    git(repo, ['push', '-q', 'origin', 'main']);

    // npm view 不连网：ON_NPM 有值就当这一版已经上架，否则答没有；别的 npm 命令照旧用真的
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    const realNpm = spawnSync('bash', ['-c', 'command -v npm'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/bash\nif [ "$1" != view ]; then exec "${realNpm}" "$@"; fi\n[ -n "\${ON_NPM:-}" ] && { echo "$ON_NPM"; exit 0; }\necho "npm error code E404" >&2; exit 1\n`, { mode: 0o755 });

    const runPreflight = (mode, bump = 'prerelease', extraEnv = {}) => {
      const ghOut = path.join(tmp, `gh-out-${mode}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
      fs.writeFileSync(ghOut, '');
      const res = spawnSync('bash', ['-c', preflightScript], {
        cwd: repo,
        env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, MODE: mode, BUMP: bump, GITHUB_OUTPUT: ghOut, RUNNER_TEMP: runnerTemp, ...extraEnv },
        encoding: 'utf8',
      });
      return { ...res, output: fs.readFileSync(ghOut, 'utf8') };
    };

    // 正向 1：publish 洁净就绪 → 退出 0 并输出 version=2.1.0；传入 GH_READ_TOKEN 时必经 ::add-mask:: 且绝不泄漏 GIT_CONFIG_* 给子进程（BE-PR306-P2-1）
    fs.writeFileSync(
      path.join(repo, 'tools', 'repo-check.mjs'),
      'if (process.env.GIT_CONFIG_COUNT || process.env.GIT_CONFIG_VALUE_0 || process.env.GIT_CONFIG_KEY_0) { console.error("LEAKED GIT_CONFIG_*"); process.exit(99); }\nprocess.exit(0);\n',
    );
    git(repo, ['add', 'tools/repo-check.mjs']);
    git(repo, ['commit', '-q', '-m', 'assert no GIT_CONFIG env leak in repo-check stub']);
    git(repo, ['push', '-q', 'origin', 'main']);
    const fakeToken = 'ghs_test_secret_token_2389';
    const expectedB64 = Buffer.from(`x-access-token:${fakeToken}`).toString('base64');
    const rPubOk = runPreflight('publish', 'prerelease', { GH_READ_TOKEN: fakeToken });
    assert.equal(rPubOk.status, 0, `publish 洁净就绪应通过且子进程不得收到 GIT_CONFIG_*：${rPubOk.stdout} ${rPubOk.stderr}`);
    assert.match(rPubOk.output, /^version=2\.1\.0$/m);
    assert.ok(rPubOk.stdout.includes(`::add-mask::${expectedB64}`), 'preflight 必须对 base64 凭据输出 ::add-mask::');
    assert.ok(rPubOk.stdout.includes(`::add-mask::AUTHORIZATION: basic ${expectedB64}`), 'preflight 必须对完整认证头输出 ::add-mask::');

    // 负向 3：publish 时工作区存在未提交改动 → 退出 4
    fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), `${validChangelog}\n`);
    const rDirty = runPreflight('publish');
    assert.equal(rDirty.status, 4, `publish 工作区非洁净必须退出 4：${rDirty.stdout} ${rDirty.stderr}`);
    assert.match(rDirty.stdout + rDirty.stderr, /工作区非洁净/);
    fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), validChangelog);

    // 负向 4：publish 时 changelog.d/ 还有未并入片段 → 退出 4 且提示 mode=prepare-pr
    const strayFrag = path.join(repo, 'changelog.d', 'stray.changed.md');
    fs.writeFileSync(strayFrag, '- 未并入的改动。\n');
    git(repo, ['add', 'changelog.d/stray.changed.md']);
    git(repo, ['commit', '-q', '-m', 'add stray fragment']);
    const rStray = runPreflight('publish');
    assert.equal(rStray.status, 4, `publish 有散落片段必须退出 4：${rStray.stdout} ${rStray.stderr}`);
    assert.match(rStray.stdout + rStray.stderr, /mode=prepare-pr/);
    git(repo, ['reset', '--hard', 'HEAD~1', '-q']);

    // 负向 5：publish 时 CHANGELOG.md 缺少当前版本切段 → 退出 4 且提示 mode=prepare-pr
    const uncutChangelog = validChangelog.replace('## [2.1.0] - 2026-12-20', '## [2.0.9] - 2026-12-10').replace(/2\.1\.0/g, '2.0.9');
    fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), uncutChangelog);
    git(repo, ['add', 'CHANGELOG.md']);
    git(repo, ['commit', '-q', '-m', 'uncut changelog']);
    const rUncut = runPreflight('publish');
    assert.equal(rUncut.status, 4, `publish 缺少当前版本切段必须退出 4：${rUncut.stdout} ${rUncut.stderr}`);
    assert.match(rUncut.stdout + rUncut.stderr, /mode=prepare-pr/);
    git(repo, ['reset', '--hard', 'HEAD~1', '-q']);

    // 负向 6：publish 时更新说明超过 120000 字符上限 → 退出 4
    const hugeChangelog = validChangelog.replace('- 两段式 PR 发版改造。', `- ${'超'.repeat(120500)}`);
    fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), hugeChangelog);
    git(repo, ['add', 'CHANGELOG.md']);
    git(repo, ['commit', '-q', '-m', 'huge release notes']);
    const rHuge = runPreflight('publish');
    assert.equal(rHuge.status, 4, `publish 更新说明超长必须退出 4：${rHuge.stdout} ${rHuge.stderr}`);
    assert.match(rHuge.stdout + rHuge.stderr, /更新说明太长/);
    git(repo, ['reset', '--hard', 'HEAD~1', '-q']);

    // 负向 6b：publish 时相对上一标签 v2.0.0 存在未记入 CHANGELOG.md 的 squash 提交 (#999) → 退出 4
    git(repo, ['commit', '--allow-empty', '-q', '-m', 'fix(gate): missing changelog PR ref (#999)']);
    const rMissingPr = runPreflight('publish');
    assert.equal(rMissingPr.status, 4, `publish 漏记 PR #999 必须退出 4：${rMissingPr.stdout} ${rMissingPr.stderr}`);
    assert.match(rMissingPr.stdout + rMissingPr.stderr, /#999/);
    git(repo, ['reset', '--hard', 'HEAD~1', '-q']);

    // 负向 7：publish 时远端标签 v2.1.0 已存在且指向非当前 HEAD（指向不同 commit）→ Fail-Closed 退出 4
    git(repo, ['tag', 'v2.1.0']);
    git(repo, ['push', '-q', 'origin', 'v2.1.0']);
    git(repo, ['tag', '-d', 'v2.1.0']);
    git(repo, ['commit', '--allow-empty', '-q', '-m', 'advance HEAD past published tag']);
    git(repo, ['push', '-q', 'origin', 'main']);
    const rDupTag = runPreflight('publish');
    assert.equal(rDupTag.status, 4, `publish 远端标签指向其他提交必须退出 4：${rDupTag.stdout} ${rDupTag.stderr}`);
    assert.match(rDupTag.stdout + rDupTag.stderr, /标签指向不一致/);

    // 正向幂等重试（BE-PR262-P2-2）：tag 已先推（指向同一 HEAD）而 npm 发布失败后重跑 publish → 复用标签并放行
    git(repo, ['push', '-q', 'origin', ':refs/tags/v2.1.0']);
    git(repo, ['tag', 'v2.1.0']);
    git(repo, ['push', '-q', 'origin', 'refs/tags/v2.1.0']);
    const rRetrySameHead = runPreflight('publish');
    assert.equal(rRetrySameHead.status, 0, `publish 同 HEAD 远端标签重试应幂等放行：${rRetrySameHead.stdout} ${rRetrySameHead.stderr}`);
    assert.match(rRetrySameHead.stdout, /幂等复用标签/);
    assert.match(rRetrySameHead.output, /^version=2\.1\.0$/m);
    // 同一版被启动两次：第一次发完，排在后面的那次标签也指向同一 HEAD，但 npm 上已经有了 → 停，不去覆盖发布页附件
    const rTwice = runPreflight('publish', 'prerelease', { ON_NPM: '2.1.0' });
    assert.equal(rTwice.status, 4, `npm 上已有这一版必须退出 4：${rTwice.stdout} ${rTwice.stderr}`);
    assert.match(rTwice.stdout + rTwice.stderr, /这一版已经上架/);
    git(repo, ['push', '-q', 'origin', ':refs/tags/v2.1.0']);
    git(repo, ['tag', '-d', 'v2.1.0']);

    // 正向 2：prepare-pr 升 patch → v2.1.1（远端存在同名 release/v2.1.1 分支时打印 notice 并放行）
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/release/v2.1.1']);
    const rPrepOk = runPreflight('prepare-pr', 'patch');
    assert.equal(rPrepOk.status, 0, `prepare-pr 目标标签未占用时应放行：${rPrepOk.stdout} ${rPrepOk.stderr}`);
    assert.match(rPrepOk.output, /^version=2\.1\.1$/m);
    assert.match(rPrepOk.stdout, /--force-with-lease/);

    // 负向 8：prepare-pr 目标 bump 版本标签 v2.1.1 已存在于远端 → 退出 4
    git(repo, ['tag', 'v2.1.1']);
    git(repo, ['push', '-q', 'origin', 'v2.1.1']);
    git(repo, ['tag', '-d', 'v2.1.1']);
    const rPrepDup = runPreflight('prepare-pr', 'patch');
    assert.equal(rPrepDup.status, 4, `prepare-pr 目标标签已存在必须退出 4：${rPrepDup.stdout} ${rPrepDup.stderr}`);
    assert.match(rPrepDup.stdout + rPrepDup.stderr, /版本已发过/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('release.yml：P2-277-1 / P2-277-2 静态门禁负向变异必红 + publish 打标签幂等重试实跑', () => {
  if (process.platform === 'win32') return;
  const base = read('.github/workflows/release.yml');
  assertReleaseTwoStageSecurity(base);
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace('          persist-credentials: false\n', '')),
    /persist-credentials: false/,
    '去掉 guard persist-credentials: false 必红',
  );
  assert.throws(
    () => assertReleaseTwoStageSecurity(base.replace('git push origin "refs/tags/v$VERSION"', 'git push origin "v$VERSION"')),
    /refs\/tags\/ 前缀/,
    '退回裸标签推送必红',
  );
  const doc = parseYaml(base, { strict: true, uniqueKeys: true });
  const tagScript = doc.jobs['publish-release'].steps.find(s => typeof s.run === 'string' && s.run.includes('git tag "v$VERSION"'))?.run;
  assert.ok(tagScript, '缺 publish 打标签脚本');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-release-tag-'));
  try {
    const bare = path.join(tmp, 'origin.git');
    const repo = path.join(tmp, 'work');
    const bin = path.join(tmp, 'bin');
    for (const d of [bare, repo, bin, path.join(repo, 'out/release/assets'), path.join(repo, 'tools/ci')]) fs.mkdirSync(d, { recursive: true });
    fs.copyFileSync(path.join(REPO, 'tools/ci/not-on-npm.mjs'), path.join(repo, 'tools/ci/not-on-npm.mjs'));
    fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\n[ -n "$ON_NPM" ] && { echo "$ON_NPM"; exit 0; }\necho "npm error code E404" >&2; exit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nif [ "$1" = "release" ] && [ "$2" = "view" ] && [ "${MOCK_RELEASE_EXISTS:-0}" != "1" ]; then exit 1; fi\nexit 0\n', { mode: 0o755 });
    const git = args => {
      const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
      return r.stdout.trim();
    };
    spawnSync('git', ['init', '--bare', '-q', bare]);
    git(['init', '-b', 'main', '-q']);
    git(['config', 'user.name', 't']);
    git(['config', 'user.email', 't@example.invalid']);
    git(['remote', 'add', 'origin', bare]);
    fs.writeFileSync(path.join(repo, 'f.txt'), '1');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'init']);
    const runTag = (releaseExists = false, onNpm = '') => spawnSync('bash', ['-c', tagScript], {
      cwd: repo,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, VERSION: '9.9.9', DIST: 'latest', GITHUB_REPOSITORY: 'example/repo', MOCK_RELEASE_EXISTS: releaseExists ? '1' : '0', ON_NPM: onNpm },
      encoding: 'utf8',
    });

    // 空资产目录：在打 tag / push 前退出 4，本地与远端均不得产生标签
    const rEmpty = runTag();
    assert.equal(rEmpty.status, 4, rEmpty.stderr);
    assert.match(rEmpty.stdout + rEmpty.stderr, /缺少发布资产/);
    assert.throws(() => git(['rev-parse', '--verify', 'refs/tags/v9.9.9']));
    assert.equal(git(['ls-remote', '--tags', 'origin']), '');

    // 首次发布与重试（本地+远端已有同 HEAD 标签）均成功且幂等
    fs.writeFileSync(path.join(repo, 'out/release/assets/a.tar'), 'asset');
    const rFirst = runTag();
    assert.equal(rFirst.status, 0, `首次打标签推送应成功：${rFirst.stdout} ${rFirst.stderr}`);
    const rRetry = runTag(true);
    assert.equal(rRetry.status, 0, `同 HEAD 已有标签重试必须幂等成功：${rRetry.stderr}`);
    // 排在后面的第二次发布，开头那次查 npm 还查不到；走到这里已经有了 → 停，不去覆盖发布页附件
    const rTwice = runTag(true, '9.9.9');
    assert.equal(rTwice.status, 4, rTwice.stderr);
    assert.match(rTwice.stdout, /这一版已经上架/);

    // 本地标签指向不同 commit：Fail-Closed 拒覆
    git(['commit', '--allow-empty', '-q', '-m', 'next commit']);
    const rConflict = runTag();
    assert.equal(rConflict.status, 4, '标签指向不同 commit 必红');
    assert.match(rConflict.stdout + rConflict.stderr, /标签指向不一致/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('conformance-5090.yml：PR 先过轻量 filter，改到帧源且开了 5090 才排显卡队；夜间一致性（限 10 分钟）→ 夜间重建', () => {
  const text = read('.github/workflows/conformance-5090.yml'), jobs = jobsOf(text);
  assert.deepEqual(Object.keys(jobs), ['filter', 'conformance-5090', 'nightly-rebuild']);
  for (const t of ['pull_request:', 'schedule:', 'workflow_dispatch:', 'workflow_call:']) assert.ok(text.includes(`\n  ${t}`), `缺触发 ${t}`);
  assert.match(text, /^permissions:\n {2}contents: read$/m);
  assert.doesNotMatch(text, /contents: write|write-all/);
  for (const [k, v] of Object.entries(jobs)) assert.match(v, /timeout-minutes:\s*\d+/, `${k} 没有 timeout-minutes`);

  assert.match(jobs.filter, /runs-on: ubuntu-24\.04/);
  assert.match(jobs.filter, /timeout-minutes: 5\b/);
  // 「PR 分支」：直接由 pull_request 触发，或 workflow_call 显式 mode=pr。从 PR 调用 workflow_call 时 event_name 也是 pull_request，
  // 只能靠 from_call 哨兵（workflow_call 下默认 true，直接触发时没有 inputs）区分；mode 传空串也要走夜间链
  const PR = "((github.event_name == 'pull_request' && !inputs.from_call) || (inputs.from_call && inputs.mode == 'pr'))";
  assert.match(text, /workflow_call:\n {4}inputs:\n {6}mode:\n[\s\S]*?default: nightly\n/);
  assert.match(text, /\n {6}from_call:\n(?: {8}.*\n)*? {8}type: boolean\n(?: {8}.*\n)*? {8}default: true\n/, 'workflow_call 要有布尔哨兵 from_call，默认 true');
  assert.doesNotMatch(text, /!inputs\.mode\b/, '用 !inputs.mode 判 PR：从 PR 调用并传 mode: \'\' 会误走 PR 分支');
  assert.ok(jobs.filter.includes(`if: ${PR}\n`), 'filter 只在 PR 分支跑');
  const out = /frame_sources_changed: \$\{\{ steps\.([\w-]+)\.outputs\.frame_sources_changed \}\}/.exec(jobs.filter);
  assert.ok(out, 'filter 要把判定结果交给 jobs.filter.outputs');
  assert.match(jobs.filter, new RegExp(`- id: ${out[1]}\\n`), `outputs 引用的步骤 id ${out[1]} 不存在`);
  assert.match(jobs.filter, /fetch-depth: 0\b/, '三点差异要能找到合并基');
  assert.match(jobs.filter, /BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(jobs.filter, /HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.doesNotMatch(text, /HEAD~1|HEAD\^/, '只比最后一个提交会漏掉前面改帧源的提交');
  assert.match(jobs.filter, /git diff -z --name-only --no-renames "\$BASE_SHA\.\.\.\$HEAD_SHA" \| node tests\/ci\/conformance-filter\.mjs --null >> "\$GITHUB_OUTPUT"/);
  assert.match(text, /cron: '\d+ \d+ \* \* \*'/, '夜间流水每天一次');

  const gpu = jobs['conformance-5090'];
  assert.match(gpu, /runs-on: \[self-hosted, linux, x64, rtx5090\]/);
  assert.match(gpu, /timeout-minutes: 10\b/);
  assert.match(gpu, /needs: \[filter\]/);
  assert.match(gpu, /concurrency:\n\s+group: gpu-5090\n\s+cancel-in-progress: false/);
  const cond = /if: >-\n([\s\S]*?)\n {4}\S/.exec(gpu)?.[1] ?? '';
  assert.match(cond, /vars\.BEIMING_5090_RUNNER == 'true'/);
  assert.match(cond, /!cancelled\(\)/, 'filter 被跳过时不能连带跳过');
  const flat = cond.replace(/\s+/g, ' ');
  assert.ok(flat.includes(`(${PR} && needs.filter.result == 'success' && needs.filter.outputs.frame_sources_changed == 'true')`), cond);
  assert.ok(flat.includes(`!${PR})`), cond);
  // 自托管运行器只跑同仓分支的 PR：fork 的代码不受信
  const sameRepo = "(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)";
  assert.ok(flat.includes(sameRepo), 'conformance-5090 缺同仓来源守卫');
  // 一致性运行器必须先核查容器内无 Blender 可执行文件（PATH、环境变量与常见路径），命中或扫描失败均以退出码 3 拦截
  const gpuSteps = gpu.split(/\n {6}- /).slice(1).map(s => `- ${s}`);
  const noBlenderIdx = gpuSteps.findIndex(s => /^- id: check-no-blender\b/.test(s));
  const npmCiIdx = gpuSteps.findIndex(s => /run:\s*npm ci\b/.test(s));
  const suiteIdx = gpuSteps.findIndex(s => s.includes("node --test 'beiming/kernel/conformance/"));
  assert.ok(noBlenderIdx >= 0, 'conformance-5090 缺 id: check-no-blender 隔离核查步骤');
  assert.ok(npmCiIdx > noBlenderIdx, 'check-no-blender 步骤必须在 npm ci 之前执行');
  assert.ok(suiteIdx > npmCiIdx, '一致性测试套件必须在 npm ci 与隔离核查之后执行');
  const noBlenderStep = gpuSteps[noBlenderIdx];
  const noBlenderBlock = runBlocks(noBlenderStep, '.github/workflows/conformance-5090.yml')[0];
  assert.ok(noBlenderBlock, 'check-no-blender 步骤缺 run 脚本');
  assert.match(noBlenderBlock.text, /command -v "\$name"/, '无 Blender 核查需覆盖 command -v');
  assert.match(noBlenderBlock.text, /which "\$name"/, '无 Blender 核查需覆盖 which');
  assert.match(noBlenderBlock.text, /::error::/, '无 Blender 核查失败时应输出 ::error:: 注解');
  if (process.platform !== 'win32') {
    const nbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'i6-no-blender-'));
    try {
      const cleanBin = path.join(nbDir, 'clean-bin');
      const failFindBin = path.join(nbDir, 'fail-find-bin');
      const dirtyBin = path.join(nbDir, 'dirty-bin');
      const scanDir = path.join(nbDir, 'scan');
      const scanLinkDir = path.join(nbDir, 'scan-link');
      const scanClean = path.join(nbDir, 'scan-clean');
      fs.mkdirSync(cleanBin, { recursive: true });
      fs.mkdirSync(failFindBin, { recursive: true });
      fs.mkdirSync(dirtyBin, { recursive: true });
      fs.mkdirSync(path.join(scanDir, 'blender-5.2'), { recursive: true });
      fs.mkdirSync(scanLinkDir, { recursive: true });
      fs.mkdirSync(path.join(scanClean, 'blender'), { recursive: true });
      fs.mkdirSync(path.join(scanClean, 'nonexec'), { recursive: true });
      fs.writeFileSync(path.join(scanClean, 'blender', 'readme.txt'), 'dir named blender only\n');
      // 放行边界：无执行权限同名文件、无关 blender-foo 可执行文件、悬空软链接均不得误报
      fs.writeFileSync(path.join(scanClean, 'nonexec', 'blender'), 'not executable\n', { mode: 0o644 });
      fs.writeFileSync(path.join(scanClean, 'blender-foo'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.symlinkSync(path.join(nbDir, 'does-not-exist-target'), path.join(scanClean, 'blender-launcher'));
      fs.symlinkSync(path.join(scanClean, 'blender'), path.join(scanClean, 'blender-softwaregl'));
      // 拦截目标：PATH 内可执行文件、常见路径内可执行文件、指向可执行文件的软链接、BEIMING_BLENDER 与 find 失败
      const fakePathBin = path.join(dirtyBin, 'blender');
      fs.writeFileSync(fakePathBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const fakeScanBin = path.join(scanDir, 'blender-5.2', 'blender');
      fs.writeFileSync(fakeScanBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const realExecTarget = path.join(nbDir, 'real-bin-target');
      fs.writeFileSync(realExecTarget, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.symlinkSync(realExecTarget, path.join(scanLinkDir, 'blender-softwaregl'));
      fs.writeFileSync(path.join(failFindBin, 'find'), '#!/bin/sh\necho "permission denied" >&2\nexit 1\n', { mode: 0o755 });
      const bashBin = ['/bin/bash', '/usr/bin/bash'].find(p => fs.existsSync(p)) ?? 'bash';
      const findBin = ['/usr/bin/find', '/bin/find'].find(p => fs.existsSync(p));
      const whichBin = ['/usr/bin/which', '/bin/which'].find(p => fs.existsSync(p));
      if (findBin) fs.symlinkSync(findBin, path.join(cleanBin, 'find'));
      if (whichBin) {
        fs.symlinkSync(whichBin, path.join(cleanBin, 'which'));
        fs.symlinkSync(whichBin, path.join(failFindBin, 'which'));
      }
      const safePath = findBin ? cleanBin : `${cleanBin}:/usr/bin:/bin`;
      const baseEnv = { ...process.env, PATH: safePath, HOME: nbDir, BLENDER_CHECK_DIRS: scanClean, BEIMING_BLENDER: '', BLENDER_BIN: '' };
      const rOk = spawnSync(bashBin, ['-c', noBlenderBlock.text], { env: baseEnv, encoding: 'utf8' });
      assert.equal(rOk.status, 0, `无 Blender 环境（含同名目录、无执行权限文件、无关 blender-foo、悬空与目录软链）应放行：${rOk.stdout} ${rOk.stderr}`);
      const rPath = spawnSync(bashBin, ['-c', noBlenderBlock.text], { env: { ...baseEnv, PATH: `${dirtyBin}:${safePath}` }, encoding: 'utf8' });
      assert.equal(rPath.status, 3, `PATH 中存在 blender 时应 exit 3：${rPath.stdout} ${rPath.stderr}`);
      assert.match(rPath.stdout + rPath.stderr, /::error::/);
      const rDir = spawnSync(bashBin, ['-c', noBlenderBlock.text], { env: { ...baseEnv, BLENDER_CHECK_DIRS: scanDir }, encoding: 'utf8' });
      assert.equal(rDir.status, 3, `常见路径中存在 blender 时应 exit 3：${rDir.stdout} ${rDir.stderr}`);
      assert.match(rDir.stdout + rDir.stderr, /::error::/);
      const rLink = spawnSync(bashBin, ['-c', noBlenderBlock.text], { env: { ...baseEnv, BLENDER_CHECK_DIRS: scanLinkDir }, encoding: 'utf8' });
      assert.equal(rLink.status, 3, `指向可执行普通文件的 blender-softwaregl 软链应 exit 3：${rLink.stdout} ${rLink.stderr}`);
      assert.match(rLink.stdout + rLink.stderr, /::error::/);
      const rEnv = spawnSync(bashBin, ['-c', noBlenderBlock.text], { env: { ...baseEnv, BEIMING_BLENDER: fakeScanBin }, encoding: 'utf8' });
      assert.equal(rEnv.status, 3, `BEIMING_BLENDER 指向可执行文件时应 exit 3：${rEnv.stdout} ${rEnv.stderr}`);
      assert.match(rEnv.stdout + rEnv.stderr, /::error::/);
      const rEnvDir = spawnSync(bashBin, ['-c', noBlenderBlock.text], { env: { ...baseEnv, BEIMING_BLENDER: path.join(scanClean, 'blender') }, encoding: 'utf8' });
      assert.equal(rEnvDir.status, 0, `BEIMING_BLENDER 指向目录时不应误报：${rEnvDir.stdout} ${rEnvDir.stderr}`);
      const rFindFail = spawnSync(bashBin, ['-c', noBlenderBlock.text], { env: { ...baseEnv, PATH: failFindBin }, encoding: 'utf8' });
      assert.equal(rFindFail.status, 3, `find 扫描失败时必须 fail-closed（exit 3），不得当成零命中：${rFindFail.stdout} ${rFindFail.stderr}`);
      assert.match(rFindFail.stdout + rFindFail.stderr, /::error::/);
    } finally {
      fs.rmSync(nbDir, { recursive: true, force: true });
    }
  }
  // 一致性要真跑帧源实渲测试（只读表的测试把 render() 改坏也全绿），且先确认浏览器在，免得实渲测试自己跳过
  for (const g of ['beiming/kernel/conformance/', 'beiming/calib/', 'beiming/sources/three/', 'beiming/sources/blender/', 'beiming/host/page/']) {
    assert.ok(gpu.includes(`'${g}*.test.mjs'`), `一致性命令缺 ${g}`);
  }
  assert.match(gpu, /import\('\.\/tests\/ci\/browser\.mjs'\)[^\n]*process\.exit\(3\)/);
  // 只有空的浏览器目录时 browserOk 也为真，render.test.mjs 起不了帧源就 t.skip、整步照绿：先真起停一次，起不来 exit 3
  const boot = /import\('\.\/beiming\/host\/page\/host\.mjs'\)[^\n]*/.exec(gpu)?.[0] ?? '';
  assert.match(boot, /await startSource\(\)[^\n]*await s\.stop\(\)[^\n]*process\.exit\(3\)/, '一致性前要真起停一次 three 帧源');
  assert.ok(gpu.indexOf(boot) < gpu.indexOf("node --test 'beiming/kernel/conformance/"), '起停帧源要在跑套件之前');

  const nightly = jobs['nightly-rebuild'];
  assert.match(nightly, /needs: conformance-5090\b/);
  // 不写状态函数会被套上隐式 success()：夜间链里祖先 filter 是 skipped，会连带跳过。只认 if 里的条件，注释里写了不算
  const nightlyCond = (/if: >-\n([\s\S]*?)\n {4}\S/.exec(nightly)?.[1] ?? '').replace(/\s+/g, ' ').trim();
  assert.ok(nightlyCond.startsWith("!cancelled() && needs['conformance-5090'].result == 'success' && "), nightlyCond);
  // render.test.mjs 起不了帧源就 t.skip，node --test 仍退出 0：three 那一条用 TAP 落盘，出现 # SKIP 就 exit 3
  assert.match(gpu, /set -eo pipefail\n/);
  assert.match(gpu, /\n\s+rc=0\n\s+node --test --test-reporter=tap 'beiming\/sources\/three\/\*\.test\.mjs' > "\$TAP" \|\| rc=\$\?\n/, 'three 实渲测试要用 TAP 报告并落盘，退出码先记下');
  // 不得用 grep / tee 判跳过：缺命令（127）或文件不可读（2）会被 if grep 当成未命中放行。命令行里不许出现，注释里提到不算
  assert.doesNotMatch(gpu.replace(/^\s*#.*$/gm, ''), /\b(grep|tee)\b/, '判跳过只靠 node');
  // 校验脚本拿出来真跑：bash 双引号里没有 $ ` \" 时内容原样交给 node
  const verify = /\n\s+TAP="\$TAP" node --input-type=module -e "([^"\n]*readFileSync[^"\n]*)"\n\s+test "\$rc" -eq 0 \|\| exit "\$rc"\n/.exec(gpu)?.[1];
  assert.ok(verify && !/[$`]/.test(verify), 'three 的 TAP 要由 node 校验，之后再按测试自己的退出码收尾');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'i6-tap-'));
  const OK = 'TAP version 13\nok 1 - a\n# tests 1\n# skipped 0\n';
  for (const [name, tap, want] of [
    ['通过', OK, 0],
    ['有 # SKIP 指令', OK.replace('ok 1 - a', 'ok 1 - a # SKIP 起不了帧源'), 3],
    ['汇总里跳过数非零', OK.replace('# skipped 0', '# skipped 2'), 3],
    ['没有用例', OK.replace('# tests 1', '# tests 0'), 3],
    ['空文件', '', 3],
    ['文件不存在', null, 1],
  ]) {
    const TAP = path.join(dir, `${name}.tap`);
    if (tap !== null) fs.writeFileSync(TAP, tap);
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', verify], { env: { ...process.env, TAP }, encoding: 'utf8' });
    assert.equal(r.status, want, `${name}：${r.stderr}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(nightly.replace(/\s+/g, ' ').includes(`!${PR} &&`), 'PR 里一致性通过也不能触发夜间重建');
  assert.ok(nightly.replace(/\s+/g, ' ').includes(sameRepo), 'nightly-rebuild 缺同仓来源守卫');
  assert.match(nightly, /uses: actions\/setup-node@/);
  assert.match(nightly, /npm ci/);
  // nightly-rebuild 真实入口存在且无条件执行，禁止 hashFiles(...) == '' 的 ::notice:: 假绿跳过回退
  for (const entry of ['tools/nightly/rebuild.mjs', 'tools/nightly/ci-workflow.mjs']) {
    assert.ok(fs.existsSync(path.join(REPO, entry)), `定时任务入口 ${entry} 必须真实存在`);
  }
  const parsedWorkflow = parseYaml(text, { strict: true, uniqueKeys: true });
  assert.deepEqual(parsedWorkflow.jobs['nightly-rebuild'].permissions, { contents: 'read', actions: 'read' }, 'nightly-rebuild 需只读 actions: read 以查询远端共享缓存采集日');
  assert.deepEqual(parsedWorkflow.jobs['nightly-rebuild'].concurrency, { group: 'nightly-rebuild-${{ github.ref }}', 'cancel-in-progress': false }, 'nightly-rebuild 需按完整 github.ref 设独立串行并发组，避免同名分支与标签互相挤队且不占用 gpu-5090');
  assert.match(nightly, /timeout-minutes:\s*130\b/, 'nightly-rebuild 作业超时需为 130 分钟（120 分钟预算 + 10 分钟红灯落盘余量）');
  assert.doesNotMatch(nightly, /\bsave-always:\s*true\b/, 'actions/cache post-if 受 success() 限制，不得依赖 save-always: true 保存红灯预算缓存');
  const nightlySteps = parsedWorkflow.jobs['nightly-rebuild'].steps;
  const nightlyCheckout = nightlySteps.find(s => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@'));
  assert.ok(nightlyCheckout, 'nightly-rebuild 缺 actions/checkout 步骤');
  assert.strictEqual(nightlyCheckout.with?.['fetch-depth'], 0, 'nightly-rebuild 检出的 with.fetch-depth 必须为数字 0 以便 --governance 采集当日全部非合并提交');
  assert.equal(nightlySteps.find(s => typeof s.uses === 'string' && s.uses.startsWith('actions/download-artifact@')), undefined, '上游考试作业已拆，nightly-rebuild 不得再下载 nightly-exam-report');
  const prepStep = nightlySteps.find(s => s.id === 'prep');
  assert.ok(prepStep && typeof prepStep.run === 'string', 'nightly-rebuild 缺 id: prep 日期与远端缓存键选择步骤');
  assert.equal(prepStep.env?.GITHUB_REF, '${{ github.ref }}', 'prep 步骤需传入完整 GITHUB_REF 隔离同名分支与标签');
  assert.match(prepStep.run, /NIGHTLY_DATE="\$\(node tools\/nightly\/ci-workflow\.mjs resolve-window --out out\/nightly-date\.txt >\/dev\/null && node tools\/nightly\/ci-workflow\.mjs read-date --file out\/nightly-date\.txt\)"/, 'prep 步骤需用 resolve-window 按不可变 run.created_at 锁定采集日期');
  assert.match(prepStep.run, /case "\$\{GITHUB_REF:-\}" in[\s\S]*refs\/heads\/\*\|refs\/tags\/\*\)[\s\S]*RESTORE_KEY="\$\(node tools\/nightly\/ci-workflow\.mjs select-prev-cache-key --current-date "\$NIGHTLY_DATE" \|\| true\)"/);
  const cacheRestoreStep = nightlySteps.find(s => typeof s.uses === 'string' && s.uses.startsWith('actions/cache/restore@'));
  const cacheSaveStep = nightlySteps.find(s => typeof s.uses === 'string' && s.uses.startsWith('actions/cache/save@'));
  assert.ok(cacheRestoreStep, 'nightly-rebuild 需用 actions/cache/restore 按精确键恢复 .nightly-state 预算缓存');
  assert.ok(cacheSaveStep, 'nightly-rebuild 需用独立 actions/cache/save 保存有效预算状态（含超预算红灯）');
  assert.equal(cacheRestoreStep.id, 'restore_cache', 'restore 步骤需有 id: restore_cache 供下游核对 cache-matched-key');
  assert.equal(cacheRestoreStep.if, "steps.prep.outputs.restore_key != ''");
  assert.equal(cacheRestoreStep.with?.key, '${{ steps.prep.outputs.restore_key }}');
  assert.equal(cacheRestoreStep.with?.['restore-keys'], undefined, '恢复必须走精确键，禁止无日期前缀回退被旧工作流或未来日期抢占');
  assert.match(String(cacheSaveStep.with?.key ?? ''), /^nightly-rebuild-state-v2-\$\{\{\s*github\.ref_name\s*\}\}-\$\{\{\s*steps\.prep\.outputs\.nightly_date\s*\}\}-\$\{\{\s*github\.run_id\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}$/);
  assert.equal(cacheSaveStep.if, "always() && !cancelled() && steps.nightly.outputs.budget_state_valid == 'true'");
  const nightlyRunStep = nightlySteps.find(s => s.id === 'nightly');
  assert.ok(nightlyRunStep && typeof nightlyRunStep.run === 'string', 'nightly-rebuild 缺 id: nightly 执行步骤');
  assert.equal(nightlyRunStep.env?.GITHUB_REF, '${{ github.ref }}', 'nightly 步骤需传入完整 GITHUB_REF');
  assert.equal(nightlyRunStep.env?.RESTORE_KEY, '${{ steps.prep.outputs.restore_key }}', 'nightly 步骤需接收期望恢复键');
  assert.equal(nightlyRunStep.env?.MATCHED_CACHE_KEY, '${{ steps.restore_cache.outputs.cache-matched-key }}', 'nightly 步骤需核对实际命中缓存键');
  const activeNightlyLines = nightlyRunStep.run
    .split(/\r?\n/)
    .map(l => l.trimEnd())
    .filter(l => l.trim().length > 0 && !/^\s*#/.test(l))
    .join('\n');
  assert.match(
    activeNightlyLines,
    /^set -euo pipefail\nif \[ -z "\$\{RESTORE_KEY:-\}" \] \|\| \[ "\$\{MATCHED_CACHE_KEY:-\}" != "\$RESTORE_KEY" \]; then\n\s+rm -rf \.nightly-state\n\s+if \[ -n "\$\{RESTORE_KEY:-\}" \]; then\n\s+echo "::warning::[^"\n$`\\;<>|&]+"\n\s+fi\nfi\nnode tools\/nightly\/ci-workflow\.mjs preflight-git\n/,
    '无期望恢复键或非精确命中时必须先执行 rm -rf .nightly-state 作为 set -euo pipefail 后的首个有效命令，告警行禁止拼接命令，且早于全部读写路径',
  );
  // Node 依赖只装一次：prep-integration-env 已 npm ci，nightly 步骤不得再装一遍（一次冷装约 40 秒）
  assert.doesNotMatch(activeNightlyLines, /npm ci/, 'nightly 步骤不得重复 npm ci（prep-integration-env 已装好）');
  assert.equal((nightlySteps.filter(s => typeof s.run === 'string' && /^\s*npm ci\s*$/m.test(s.run)).length), 1, 'nightly-rebuild 整个作业只允许一次 npm ci');
  assert.match(activeNightlyLines, /^\s*node tools\/nightly\/ci-workflow\.mjs preflight-git\s*$/m, '重活前需经 ci-workflow.mjs preflight-git 静默核验完整历史与 --since-as-filter');
  assert.match(
    activeNightlyLines,
    /^\s*if \[ -n "\$\{RESTORE_KEY:-\}" \] && \[ "\$\{MATCHED_CACHE_KEY:-\}" = "\$RESTORE_KEY" \] && \[ -f \.nightly-state\/prev-report\.json \]; then\s*$/m,
    '仅在请求键非空且精确命中时才允许读取本地历史预算缓存',
  );
  assert.match(activeNightlyLines, /node tools\/nightly\/ci-workflow\.mjs check-prev-cache --file \.nightly-state\/prev-report\.json --current-date "\$NIGHTLY_DATE"/, '恢复历史缓存前需经共享校验并核对采集日期');
  assert.match(
    activeNightlyLines,
    /^\s*node tools\/nightly\/rebuild\.mjs --run-pipeline --backend linux-vulkan-5090 --date "\$NIGHTLY_DATE" --governance --out out\/nightly-rebuild "\$\{PREV_ARGS\[@\]\}" \|\| rc=\$\?\s*$/m,
    'nightly-rebuild 实际执行命令需显式传 --date "$NIGHTLY_DATE" 与 --governance 并保留退出码 rc（上游考试作业已拆，不得再传已无人产出的 --stage-results）',
  );
  assert.doesNotMatch(activeNightlyLines, /--stage-results/, '已无步骤产出 out/nightly-stage-results.json，nightly-rebuild 不得再传 --stage-results');
  assert.match(activeNightlyLines, /--prev-report \.nightly-state\/prev-report\.json/);
  assert.match(activeNightlyLines, /node tools\/nightly\/ci-workflow\.mjs update-budget-cache --report out\/nightly-rebuild\/report\.json --state \.nightly-state\/prev-report\.json/, '需通过 update-budget-cache 校验有效预算样本后再置 budget_state_valid=true');
  assert.match(activeNightlyLines, /^\s*exit "\$rc"\s*$/m, 'nightly-rebuild 需原样返回 rebuild 退出码，不得吞掉红灯');
  assert.doesNotMatch(text, /hashFiles\(|还没有合入|还没合入|::notice::/, 'conformance-5090.yml 不得保留缺入口假绿跳过回退');
  // 只有一致性任务进显卡队：别的 job 用了 gpu-5090 会挤掉排队中的那个
  assert.equal((text.match(/group: gpu-5090/g) || []).length, 1);
});

test('run 脚本里不直接展开外部输入（标签名、PR 标题、inputs 都先进 env 再用）', () => {
  for (const f of WORKFLOWS) {
    for (const b of runBlocks(read(f), f)) {
      for (const m of b.text.matchAll(/\$\{\{\s*([^}]+?)\s*\}\}/g)) {
        assert.match(m[1], /^(matrix\.\w+|steps\.\w+\.outputs\.[\w-]+|runner\.\w+|env\.\w+)$/, `${f}:${b.line} 的 run 里直接展开了 \${{ ${m[1]} }}：先放进 env`);
      }
    }
  }
});

test('工作流里调用的仓库脚本都存在（node / python 后面的相对路径；用 hashFiles 守着的步骤允许暂缺）', () => {
  const missing = [];
  for (const f of WORKFLOWS) {
    const guarded = new Set([...read(f).matchAll(/hashFiles\('([^']+)'\)/g)].map(m => m[1]));
    for (const b of runBlocks(read(f), f)) {
      for (const m of b.text.matchAll(/(?:^|\s)node\s+((?:beiming|tools|tests|engine|routes)\/[^\s"']+\.m?js)/g)) {
        if (!fs.existsSync(path.join(REPO, m[1])) && !guarded.has(m[1])) missing.push(`${f}:${b.line} ${m[1]}`);
      }
      for (const m of b.text.matchAll(/-r\s+((?:tests|tools)\/[^\s"']+)/g)) if (!fs.existsSync(path.join(REPO, m[1]))) missing.push(`${f}:${b.line} ${m[1]}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('dependabot：每周检查 npm、pip（仅 lint 依赖）、GitHub Actions；根目录 pip 不覆盖；three 与 playwright-core 不自动升级', () => {
  const text = read('.github/dependabot.yml');
  for (const eco of ['npm', 'pip', 'github-actions']) assert.match(text, new RegExp(`package-ecosystem: ${eco}\\b`));
  // 根目录是 requirements.in → requirements.lock，Dependabot pip-compile 会改坏 requirements.txt 且不重生锁
  assert.match(text, /package-ecosystem: pip\s*\n\s*directory: \/tests\/ci/);
  assert.doesNotMatch(text, /package-ecosystem: pip[\s\S]*?directories:/);
  assert.match(text, /dependency-name: three/);
  assert.match(text, /dependency-name: playwright-core/);
  assert.equal((text.match(/interval: weekly/g) || []).length, 3);
});

test('lint 依赖按哈希固定：每个版本只出现一次，且带多平台 wheel 哈希', () => {
  const text = read('tests/ci/requirements-lint.txt');
  const pins = [...text.matchAll(/^([A-Za-z0-9_.-]+)==([\w.]+)/gm)];
  assert.ok(pins.length >= 1);
  assert.ok((text.match(/--hash=sha256:[0-9a-f]{64}/g) || []).length >= 6, 'linux / macOS / Windows 的 wheel 都要有哈希');
});

// 按 GitHub Actions 表达式语义求值（拒绝 JS 三元 ?:；!= / == 不分大小写，'' 为 falsy，与 && / || 短路语义一致）
function evalGhaRunnerEnvExpr(template, environment) {
  const m = /^\$\{\{\s*([\s\S]+?)\s*\}\}$/.exec(String(template ?? ''));
  assert.ok(m, `应为 \${{ ... }} 表达式，实际为 ${JSON.stringify(template)}`);
  assert.doesNotMatch(m[1], /\?[^?]*:/, `GitHub Actions 表达式不支持三元运算符 ?:：${JSON.stringify(template)}`);
  const eq = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
  const js = m[1]
    .replace(/([^\s]+)\s*!=\s*('[^']*')/g, '!eq($1, $2)')
    .replace(/([^\s]+)\s*==\s*('[^']*')/g, 'eq($1, $2)');
  return new Function('runner', 'eq', `return (${js});`)({ environment }, eq);
}

test('ci.yml：自托管路径跳过全部云端缓存读写，托管路径保持零回归；render 自托管优先复用预装 Playwright 且不影响 unit-matrix', () => {
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });
  // 负向自检：误写 `== 'self-hosted' && '' || 'npm'` 会落回 'npm'；误写 JS 三元 ?: 必抛错
  assert.equal(evalGhaRunnerEnvExpr("${{ runner.environment == 'self-hosted' && '' || 'npm' }}", 'self-hosted'), 'npm');
  assert.throws(() => evalGhaRunnerEnvExpr("${{ runner.environment != 'self-hosted' ? 'npm' : '' }}", 'self-hosted'), /三元/);

  for (const jobName of ['render', 'windows-paths-matrix']) {
    const steps = parsed.jobs[jobName].steps;
    const setupNode = steps.find(s => String(s.uses).startsWith('actions/setup-node@'));
    const setupPy = steps.find(s => String(s.uses).startsWith('actions/setup-python@'));
    assert.ok(setupNode && setupPy, `${jobName} 需包含 setup-node 与 setup-python`);
    assert.equal(evalGhaRunnerEnvExpr(setupNode.with?.cache, 'self-hosted'), '', `${jobName} 自托管 setup-node 不得读写 npm 云端缓存`);
    assert.equal(evalGhaRunnerEnvExpr(setupNode.with?.cache, 'github-hosted'), 'npm', `${jobName} 托管 setup-node 保持 cache: npm`);
    assert.strictEqual(evalGhaRunnerEnvExpr(setupNode.with?.['package-manager-cache'], 'self-hosted'), false, `${jobName} 自托管 setup-node 须显式禁用 package-manager-cache`);
    assert.strictEqual(evalGhaRunnerEnvExpr(setupNode.with?.['package-manager-cache'], 'github-hosted'), true, `${jobName} 托管 setup-node 保持 package-manager-cache 启用`);
  }
  // windows-paths-matrix 与 render 的依赖均只进按锁文件独立缓存的 .venv-ci：setup-python 不得再叠一层冗余 pip 云端缓存
  for (const jobName of ['windows-paths-matrix', 'render']) {
    const setupPy = parsed.jobs[jobName].steps.find(s => String(s.uses).startsWith('actions/setup-python@'));
    assert.ok(setupPy, `${jobName} 需包含 setup-python`);
    assert.equal(setupPy.with?.cache, undefined, `${jobName} 已有 .venv-ci 独立缓存，setup-python 不得再开 cache: pip`);
    assert.equal(setupPy.with?.['cache-dependency-path'], undefined, `${jobName} 的 setup-python 不再有 pip 缓存，cache-dependency-path 也应一并移除`);
  }

  // render 与 windows-paths-matrix 中所有 actions/cache 步骤均须排除 self-hosted
  const renderSteps = parsed.jobs.render.steps;
  const renderCaches = renderSteps.filter(s => String(s.uses).startsWith('actions/cache'));
  assert.deepEqual(renderCaches.map(s => s.name), [
    '缓存 Python 虚拟环境（requirements.lock）',
    '缓存 FFmpeg',
    '缓存字体',
    '缓存 WonderX 字体子集',
    '缓存 Playwright 浏览器',
    '缓存 apt 包（Chromium 的系统依赖）',
  ]);
  for (const name of ['缓存 Python 虚拟环境（requirements.lock）', '缓存 FFmpeg']) {
    assert.equal(renderCaches.find(s => s.name === name).if, "runner.environment != 'self-hosted'", `${name} 需排除自托管`);
  }
  for (const name of ['缓存字体', '缓存 Playwright 浏览器', '缓存 apt 包（Chromium 的系统依赖）']) {
    assert.equal(renderCaches.find(s => s.name === name).if, HOSTED_ONLY_IF, `${name} 需限定 matrix.setup_browser && runner.environment != 'self-hosted'`);
  }
  assert.equal(renderCaches.find(s => s.name === '缓存 WonderX 字体子集').if, "runner.environment != 'self-hosted' && (matrix.part == 'tests-rest-a' || matrix.part == 'tests-rest-b' || matrix.part == 'tests-render-env' || matrix.part == 'tests-engine-a' || matrix.part == 'tests-engine-b' || matrix.part == 'tests-beiming-a')", '字体子集缓存仅覆盖实际需要 WonderX 字体的 render 分片');
  const winSteps = parsed.jobs['windows-paths-matrix'].steps;
  const winCaches = winSteps.filter(s => String(s.uses).startsWith('actions/cache'));
  assert.deepEqual(winCaches.map(s => s.name), ['缓存 Python 虚拟环境（requirements.lock）', '缓存字体', '缓存 FFmpeg（Windows）'], 'windows-paths-matrix 应有 Python 虚拟环境、字体与 FFmpeg 云端缓存步骤');
  assert.equal(winCaches[0].if, "runner.environment != 'self-hosted' && matrix.needs_python != false", 'windows-paths-matrix .venv-ci 缓存须排除自托管且仅对 needs_python != false 的分片启用');
  assert.equal(winCaches[0].with?.path, '${{ runner.temp }}/.venv-ci', 'windows-paths-matrix .venv-ci 缓存路径须位于仓外 runner.temp');
  assert.equal(winCaches[0].with?.['restore-keys'], undefined, 'windows-paths-matrix .venv-ci 缓存严禁使用模糊 restore-keys 混入旧依赖');
  assert.equal(winCaches[1].if, "runner.environment != 'self-hosted' && (matrix.part == 'core' || startsWith(matrix.part, 'tests-core-media-') || matrix.part == 'tests-other')", 'windows-paths-matrix 字体缓存须排除自托管且仅对需字体的分片启用');
  assert.equal(winCaches[1].with?.path, '.cache/fonts', 'windows-paths-matrix 字体缓存路径须为 .cache/fonts');
  assert.equal(winCaches[1].with?.key, "fonts-win-${{ hashFiles('fonts/fonts.lock.json') }}", 'windows-paths-matrix 字体缓存键须按 fonts/fonts.lock.json 分键');
  assert.equal(winCaches[2].if, "runner.environment != 'self-hosted' && (matrix.shard_domain == 'audio')", 'windows-paths-matrix FFmpeg 缓存须排除自托管且仅对 audio:python 三片启用');

  // 托管专属作业保持云端缓存不变；unit-matrix 固定托管 ubuntu-24.04 且保持无浏览器
  for (const k of ['unit-matrix', 'unit-node24', 'check', 'env-smoke-matrix']) {
    const sn = parsed.jobs[k].steps.find(s => String(s.uses).startsWith('actions/setup-node@'));
    assert.equal(sn?.with?.cache, 'npm', `${k} 托管作业应保持 cache: npm`);
  }
  // 依赖装进独立缓存的 .venv-ci 的作业不再叠冗余 pip 云端缓存；check 用系统解释器装 ruff，仍需要 cache: pip
  for (const k of ['unit-matrix', 'unit-node24', 'render']) {
    const sp = parsed.jobs[k].steps.find(s => String(s.uses).startsWith('actions/setup-python@'));
    assert.ok(sp, `${k} 需保留 setup-python`);
    assert.equal(sp.with?.['python-version'], '3.12', `${k} 需固定 Python 3.12`);
    assert.equal(sp.with?.cache, undefined, `${k} 已独立缓存 .venv-ci，不得再开冗余 cache: pip`);
    assert.equal(sp.with?.['cache-dependency-path'], undefined, `${k} 不再有 pip 缓存，cache-dependency-path 也应一并移除`);
  }
  {
    const sp = parsed.jobs.check.steps.find(s => String(s.uses).startsWith('actions/setup-python@'));
    assert.equal(sp?.with?.cache, 'pip', 'check 作业用系统解释器装 ruff，必须保持 cache: pip');
    assert.equal(sp?.with?.['cache-dependency-path'], 'tests/ci/requirements-lint.txt', 'check 的 pip 缓存只按 ruff 锁定文件分键：业务依赖全在独立缓存的 .venv-ci，不得再把 requirements* 拉进 pip 云端缓存');
  }
  assert.doesNotMatch(JSON.stringify(parsed.jobs['unit-matrix'].steps), /playwright|ms-playwright|CI_PREBAKED_PLAYWRIGHT_DIR/, 'unit-matrix 必须保持无浏览器');

  // POSIX 真实执行 render 自托管 headless shell 步骤：尊重 PLAYWRIGHT_BROWSERS_PATH / XDG_CACHE_HOME、按 revision 增量复用只读预装目录、同版本不覆盖、旧版本不阻断
  if (process.platform !== 'win32') {
    const isolatedStep = renderSteps.find(s => s.if === ISOLATED_ONLY_IF);
    assert.ok(isolatedStep?.run, 'render 缺少自托管 headless shell 步骤');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-prebaked-pw-'));
    const prebaked = path.join(tmp, 'prebaked');
    const prebakedRev = path.join(prebaked, 'chromium_headless_shell-1161');
    try {
      const ws = path.join(tmp, 'ws');
      const binDir = path.join(ws, 'node_modules', '.bin');
      const logFile = path.join(tmp, 'pw-calls.log');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'playwright-core'), `#!/bin/sh\necho "$*" >> "${logFile}"\n`, { mode: 0o755 });

      const prebakedFfmpeg = path.join(prebaked, 'ffmpeg-1010');
      const prebakedLinks = path.join(prebaked, '.links');
      fs.mkdirSync(prebakedRev, { recursive: true });
      fs.writeFileSync(path.join(prebakedRev, 'marker.txt'), 'prebaked\n');
      fs.mkdirSync(prebakedFfmpeg, { recursive: true });
      fs.writeFileSync(path.join(prebakedFfmpeg, 'ffmpeg'), 'prebaked-ff\n');
      fs.mkdirSync(prebakedLinks, { recursive: true });
      fs.writeFileSync(path.join(prebakedLinks, 'link.txt'), 'prebaked-link\n');
      fs.chmodSync(prebakedRev, 0o555);
      fs.chmodSync(prebakedFfmpeg, 0o555);
      fs.chmodSync(prebakedLinks, 0o555);
      fs.chmodSync(prebaked, 0o555);

      const runStep = (homeDir, prebakedDir, extraEnv = {}) => {
        const env = { ...process.env, HOME: homeDir, CI_PREBAKED_PLAYWRIGHT_DIR: prebakedDir };
        delete env.PLAYWRIGHT_BROWSERS_PATH;
        delete env.XDG_CACHE_HOME;
        Object.assign(env, extraEnv);
        return spawnSync('bash', ['-c', isolatedStep.run], { cwd: ws, env, encoding: 'utf8' });
      };

      // 1) 目标为空且预装目录只读存在 → 复制且目标可写
      const home1 = path.join(tmp, 'home1');
      fs.mkdirSync(home1, { recursive: true });
      const r1 = runStep(home1, prebaked);
      assert.equal(r1.status, 0, `预装目录复制应成功：${r1.stdout} ${r1.stderr}`);
      assert.equal(fs.readFileSync(path.join(home1, '.cache', 'ms-playwright', 'chromium_headless_shell-1161', 'marker.txt'), 'utf8'), 'prebaked\n');
      assert.equal(fs.readFileSync(path.join(home1, '.cache', 'ms-playwright', 'ffmpeg-1010', 'ffmpeg'), 'utf8'), 'prebaked-ff\n');
      assert.equal(fs.readFileSync(path.join(home1, '.cache', 'ms-playwright', '.links', 'link.txt'), 'utf8'), 'prebaked-link\n');
      fs.writeFileSync(path.join(home1, '.cache', 'ms-playwright', 'chromium_headless_shell-1161', 'write-check.txt'), 'ok');

      // 2) 目标已有同 revision 但缺 ffmpeg-* / .links → 不覆盖浏览器，同时独立补齐缺失的 ffmpeg-* 与 .links
      const homeSame = path.join(tmp, 'home-same');
      const sameRev = path.join(homeSame, '.cache', 'ms-playwright', 'chromium_headless_shell-1161');
      fs.mkdirSync(sameRev, { recursive: true });
      fs.writeFileSync(path.join(sameRev, 'marker.txt'), 'existing\n');
      assert.equal(runStep(homeSame, prebaked).status, 0);
      assert.equal(fs.readFileSync(path.join(sameRev, 'marker.txt'), 'utf8'), 'existing\n', '已有同 revision 不得覆盖');
      assert.equal(fs.readFileSync(path.join(homeSame, '.cache', 'ms-playwright', 'ffmpeg-1010', 'ffmpeg'), 'utf8'), 'prebaked-ff\n', '已有同 revision 缺 ffmpeg-* 时必须独立补齐');
      assert.equal(fs.readFileSync(path.join(homeSame, '.cache', 'ms-playwright', '.links', 'link.txt'), 'utf8'), 'prebaked-link\n', '已有同 revision 缺 .links 时必须独立补齐');
      fs.writeFileSync(path.join(homeSame, '.cache', 'ms-playwright', 'ffmpeg-1010', 'ffmpeg'), 'custom-ff\n');
      assert.equal(runStep(homeSame, prebaked).status, 0);
      assert.equal(fs.readFileSync(path.join(homeSame, '.cache', 'ms-playwright', 'ffmpeg-1010', 'ffmpeg'), 'utf8'), 'custom-ff\n', '已有同版本 ffmpeg-* 不得覆盖');

      const homeStale = path.join(tmp, 'home-stale');
      fs.mkdirSync(path.join(homeStale, '.cache', 'ms-playwright', 'chromium_headless_shell-9999'), { recursive: true });
      assert.equal(runStep(homeStale, prebaked).status, 0);
      assert.equal(fs.readFileSync(path.join(homeStale, '.cache', 'ms-playwright', 'chromium_headless_shell-1161', 'marker.txt'), 'utf8'), 'prebaked\n', '旧 revision 不得阻断复制锁定 revision');
      assert.equal(fs.existsSync(path.join(homeStale, '.cache', 'ms-playwright', 'chromium_headless_shell-9999')), true);

      // 3) 尊重 PLAYWRIGHT_BROWSERS_PATH / XDG_CACHE_HOME，且 PLAYWRIGHT_BROWSERS_PATH=0 跳过复制
      const homeEnv = path.join(tmp, 'home-env');
      const customPw = path.join(tmp, 'custom-pw');
      const customXdg = path.join(tmp, 'custom-xdg');
      fs.mkdirSync(homeEnv, { recursive: true });
      assert.equal(runStep(homeEnv, prebaked, { PLAYWRIGHT_BROWSERS_PATH: customPw }).status, 0);
      assert.equal(fs.readFileSync(path.join(customPw, 'chromium_headless_shell-1161', 'marker.txt'), 'utf8'), 'prebaked\n');
      assert.equal(fs.existsSync(path.join(homeEnv, '.cache', 'ms-playwright')), false);

      assert.equal(runStep(homeEnv, prebaked, { XDG_CACHE_HOME: customXdg }).status, 0);
      assert.equal(fs.readFileSync(path.join(customXdg, 'ms-playwright', 'chromium_headless_shell-1161', 'marker.txt'), 'utf8'), 'prebaked\n');

      assert.equal(runStep(homeEnv, prebaked, { PLAYWRIGHT_BROWSERS_PATH: '0' }).status, 0);
      assert.equal(fs.existsSync(path.join(homeEnv, '.cache', 'ms-playwright')), false);

      // 4) 预装目录不存在 → 优雅回退到 playwright-core install
      const homeMiss = path.join(tmp, 'home-miss');
      fs.mkdirSync(homeMiss, { recursive: true });
      assert.equal(runStep(homeMiss, path.join(tmp, 'missing-prebaked')).status, 0);
      assert.equal(fs.readFileSync(logFile, 'utf8').trim().split('\n').length, 8, '所有场景均应调用 playwright-core install');
    } finally {
      if (fs.existsSync(prebaked)) fs.chmodSync(prebaked, 0o755);
      for (const d of [prebakedRev, path.join(prebaked, 'ffmpeg-1010'), path.join(prebaked, '.links')]) {
        if (fs.existsSync(d)) fs.chmodSync(d, 0o755);
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

const VENV_VERIFY_CODE = 'import sys; assert sys.version_info[:2] == (3, 12); import brotli, fontTools, numpy, PIL, scipy, soundfile, soxr';

// 按自托管 / 托管命中验真 / 托管重建 / 托管重建后二次验真四段拆分 Linux prepare.run，禁止跨分支正则逃逸
function assertLinuxVenvPrepareRun(runText, jobName) {
  const text = String(runText ?? '');
  assert.doesNotMatch(text, /--no-verify-hashes/, `${jobName} 严禁放宽哈希校验`);
  const top = /^([\s\S]*?)^if \[ "\$RUNNER_ENVIRONMENT" = "self-hosted" \]; then\n([\s\S]*?)^else\n([\s\S]*?)^fi\n([\s\S]*)$/m.exec(text);
  assert.ok(top, `${jobName} prepare.run 必须按 self-hosted / hosted 顶层 if/else 结构分段`);
  const [, preamble, selfHostedBlock, hostedBlock, tailBlock] = top;

  assert.match(preamble, /^set -euo pipefail\s*$/m, `${jobName} 顶部必须声明 set -euo pipefail（防止段 4 二次验真失败后仍执行末尾 echo 退出 0）`);
  assert.match(preamble, /venv="\$RUNNER_TEMP\/\.venv-ci"/, `${jobName} 虚拟环境路径必须指向 $RUNNER_TEMP/.venv-ci`);
  assert.match(preamble, /py="\$venv\/bin\/python"/, `${jobName} 虚拟环境解释器路径必须指向 $venv/bin/python`);

  // 段 1：自托管分支
  assert.match(selfHostedBlock, /^\s*py="\$SETUP_PY"\s*$/m, `${jobName} 自托管分支须保持 setup-python 解释器`);
  assert.match(selfHostedBlock, /if \[ -f requirements\.lock \]; then "\$py" -m pip install --require-hashes -r requirements\.lock/, `${jobName} 自托管分支锁文件须强制 --require-hashes`);
  assert.match(selfHostedBlock, /else "\$py" -m pip install -r requirements\.txt; fi/, `${jobName} 自托管分支无锁文件须回退 requirements.txt`);

  // 段 2 / 3 / 4：托管分支拆分为命中验真、重建、重建后二次验真三段独立断言
  const hosted = /^([\s\S]*?)^ {2}if \[ "\$VENV_CACHE_HIT" = "true" \]; then\n([\s\S]*?)^ {2}fi\n {2}if \[ "\$valid" != "true" \]; then\n([\s\S]*?)^ {2}fi\n([\s\S]*)$/m.exec(hostedBlock);
  assert.ok(hosted, `${jobName} 托管分支必须清晰拆分为命中验真 / 重建 / 重建后二次验真三段`);
  const [, hostedInit, hitVerifyBlock, rebuildBlock, postVerifyBlock] = hosted;

  assert.match(hostedInit, /^\s*valid=false\s*$/m, `${jobName} 托管分支须默认 valid=false（Fail-Closed）`);

  // 段 2：命中验真段
  const verifyLit = VENV_VERIFY_CODE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(hitVerifyBlock, new RegExp(`\\[ -x "\\$py" \\] && "\\$py" -I -c '${verifyLit}'`), `${jobName} 命中段必须独立验真解释器与全部核心锁定包`);
  assert.match(hitVerifyBlock, /^\s*valid=true\s*$/m, `${jobName} 命中验真通过后才置 valid=true`);
  assert.match(hitVerifyBlock, /::warning::Python 虚拟环境缓存缺失或不可用/, `${jobName} 命中验真失败须告警重建`);

  // 段 3：重建段（进一步拆分 requirements.lock 与 requirements.txt 两段，防止无 uv 回退漏 --require-hashes 被自托管段掩盖）
  assert.match(rebuildBlock, /^\s*rm -rf "\$venv"\s*$/m, `${jobName} 重建段必须先清空残缺 .venv-ci`);
  assert.match(rebuildBlock, /^\s*"\$SETUP_PY" -m venv "\$venv"\s*$/m, `${jobName} 重建段必须由 $SETUP_PY 重建 venv`);
  const rebuildSplit = /if \[ -f requirements\.lock \]; then\n([\s\S]*?)^\s*else\n([\s\S]*?)^\s*fi\s*$/m.exec(rebuildBlock);
  assert.ok(rebuildSplit, `${jobName} 重建段必须区分 requirements.lock 与 requirements.txt`);
  const [, lockBlock, txtBlock] = rebuildSplit;
  assert.match(lockBlock, /command -v uv >\/dev\/null 2>&1; then uv pip install --python "\$py" --require-hashes -r requirements\.lock/, `${jobName} 重建段有 uv 且有锁文件须走 uv --require-hashes`);
  assert.match(lockBlock, /else "\$py" -m pip install --require-hashes -r requirements\.lock; fi/, `${jobName} 重建段无 uv 回退 pip 必须独立保留 --require-hashes`);
  assert.match(txtBlock, /command -v uv >\/dev\/null 2>&1; then uv pip install --python "\$py" -r requirements\.txt/, `${jobName} 重建段无锁文件有 uv 须回退 requirements.txt`);
  assert.match(txtBlock, /else "\$py" -m pip install -r requirements\.txt; fi/, `${jobName} 重建段无锁文件无 uv 须回退 pip requirements.txt`);

  // 段 4：重建后二次验真段（严格位于 rebuildBlock 之外）
  assert.match(postVerifyBlock, new RegExp(`"\\$py" -I -c '${verifyLit}'`), `${jobName} 重建后必须独立执行二次 import 验真`);

  // 收尾输出
  assert.match(tailBlock, /echo "python-path=\$py" >> "\$GITHUB_OUTPUT"/, `${jobName} 末尾必须输出 python-path`);
}

// 按自托管 / 托管命中验真 / 托管重建 / 托管重建后二次验真四段拆分 Windows prepare.run，禁止跨分支正则逃逸
function assertWindowsVenvPrepareRun(runText) {
  const text = String(runText ?? '');
  assert.doesNotMatch(text, /--no-verify-hashes/, 'windows-paths-matrix 严禁放宽哈希校验');
  const top = /^([\s\S]*?)^if \(\$env:RUNNER_ENVIRONMENT -eq 'self-hosted'\) \{\n([\s\S]*?)^\} else \{\n([\s\S]*?)^\}\n([\s\S]*)$/m.exec(text);
  assert.ok(top, 'windows-paths-matrix prepare.run 必须按 self-hosted / hosted 顶层 if/else 结构分段');
  const [, preamble, selfHostedBlock, hostedBlock, tailBlock] = top;

  assert.match(preamble, /\$ErrorActionPreference\s*=\s*'Stop'/);
  assert.match(preamble, /\$venv\s*=\s*Join-Path\s+\$env:RUNNER_TEMP\s+'\.venv-ci'/);
  assert.match(preamble, /\$py\s*=\s*Join-Path\s+\$venv\s+'Scripts\\python\.exe'/);
  const verifyLit = VENV_VERIFY_CODE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(preamble, new RegExp(`\\$verifyCode\\s*=\\s*'${verifyLit}'`), 'windows-paths-matrix $verifyCode 必须验真 Python 3.12 与全部核心锁定包');

  // 段 1：自托管分支
  assert.match(selfHostedBlock, /^\s*\$py\s*=\s*\$env:SETUP_PY\s*$/m, 'windows-paths-matrix 自托管分支须保持 setup-python 解释器');
  assert.match(selfHostedBlock, /if \(Test-Path -LiteralPath 'requirements\.lock'\) \{ & \$py -m pip install --require-hashes -r requirements\.lock \}/, 'windows-paths-matrix 自托管分支锁文件须强制 --require-hashes');
  assert.match(selfHostedBlock, /else \{ & \$py -m pip install -r requirements\.txt \}/, 'windows-paths-matrix 自托管分支无锁文件须回退 requirements.txt');
  assert.match(selfHostedBlock, /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/, 'windows-paths-matrix 自托管分支安装失败必须按 $LASTEXITCODE 非零退出');

  // 段 2 / 3 / 4：托管分支拆分为命中验真、重建、重建后二次验真三段
  const hosted = /^([\s\S]*?)^ {2}if \(\$env:VENV_CACHE_HIT -eq 'true'\) \{\n([\s\S]*?)^ {2}\}\n {2}if \(-not \$valid\) \{\n([\s\S]*?)^ {2}\}\n([\s\S]*)$/m.exec(hostedBlock);
  assert.ok(hosted, 'windows-paths-matrix 托管分支必须清晰拆分为命中验真 / 重建 / 重建后二次验真三段');
  const [, hostedInit, hitVerifyBlock, rebuildBlock, postVerifyBlock] = hosted;

  assert.match(hostedInit, /^\s*\$valid\s*=\s*\$false\s*$/m, 'windows-paths-matrix 托管分支须默认 $valid = $false（Fail-Closed）');

  // 段 2：命中验真段
  assert.match(hitVerifyBlock, /Test-Path -LiteralPath \$py -PathType Leaf/, 'windows-paths-matrix 命中段须确认 $py 为常规文件');
  assert.match(hitVerifyBlock, /& \$py -I -c \$verifyCode/, 'windows-paths-matrix 命中段必须独立执行 & $py -I -c $verifyCode 验真');
  assert.match(hitVerifyBlock, /if \(\$LASTEXITCODE -eq 0\) \{ \$valid = \$true \}/, 'windows-paths-matrix 命中验真返回 0 才置 $valid = $true');
  assert.match(hitVerifyBlock, /::warning::Python 虚拟环境缓存缺失或不可用/, 'windows-paths-matrix 命中验真失败须告警重建');

  // 段 3：重建段（进一步拆分 requirements.lock 与 requirements.txt 两段）
  assert.match(rebuildBlock, /Remove-Item -LiteralPath \$venv -Recurse -Force/, 'windows-paths-matrix 重建段必须先清空残缺 .venv-ci');
  assert.match(rebuildBlock, /& \$env:SETUP_PY -m venv \$venv\n\s+if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/, 'windows-paths-matrix 重建段必须用 $env:SETUP_PY 建 venv 并核对 $LASTEXITCODE');
  const rebuildSplit = /if \(Test-Path -LiteralPath 'requirements\.lock'\) \{\n([\s\S]*?)^\s*\} else \{\n([\s\S]*?)^\s*\}\n\s*if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/m.exec(rebuildBlock);
  assert.ok(rebuildSplit, 'windows-paths-matrix 重建段必须区分 requirements.lock 与 requirements.txt 并在安装后校验 $LASTEXITCODE');
  const [, lockBlock, txtBlock] = rebuildSplit;
  assert.match(lockBlock, /Get-Command uv -ErrorAction SilentlyContinue\) \{ uv pip install --python \$py --require-hashes -r requirements\.lock \}/, 'windows-paths-matrix 重建段有 uv 且有锁文件须走 uv --require-hashes');
  assert.match(lockBlock, /else \{ & \$py -m pip install --require-hashes -r requirements\.lock \}/, 'windows-paths-matrix 重建段无 uv 回退 pip 必须独立保留 --require-hashes');
  assert.match(txtBlock, /Get-Command uv -ErrorAction SilentlyContinue\) \{ uv pip install --python \$py -r requirements\.txt \}/, 'windows-paths-matrix 重建段无锁文件有 uv 须回退 requirements.txt');
  assert.match(txtBlock, /else \{ & \$py -m pip install -r requirements\.txt \}/, 'windows-paths-matrix 重建段无锁文件无 uv 须回退 pip requirements.txt');

  // 段 4：重建后二次验真段（严格位于 rebuildBlock 之外）
  assert.match(postVerifyBlock, /\$global:LASTEXITCODE\s*=\s*0\n\s*& \$py -I -c \$verifyCode\n\s*if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/, 'windows-paths-matrix 重建后必须独立执行二次 import 验真并校验 $LASTEXITCODE');

  // 收尾输出
  assert.match(tailBlock, /"python-path=\$py"\s*\|\s*Out-File\s+-FilePath\s+\$env:GITHUB_OUTPUT\s+-Encoding\s+utf8\s+-Append/);
}

test('assertLinuxVenvPrepareRun / assertWindowsVenvPrepareRun：三段拆分反变异自检（删命中验真 / 删重建后二次验真 / 托管无 uv 漏 --require-hashes 均必红）', () => {
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });
  const linuxRun = parsed.jobs['unit-matrix'].steps.find(s => s.id === 'venv').run;
  const winRun = parsed.jobs['windows-paths-matrix'].steps.find(s => s.id === 'venv').run;
  assertLinuxVenvPrepareRun(linuxRun, 'unit-matrix');
  assertWindowsVenvPrepareRun(winRun);

  // Linux 反变异：1) 删顶部 set -euo pipefail 2) 删命中验真 3) 删重建后二次验真 4) 托管无 uv 回退删 --require-hashes
  assert.throws(() => assertLinuxVenvPrepareRun(linuxRun.replace(/^set -euo pipefail\s*\n/m, ''), 'mut-strict'), /set -euo pipefail/);
  assert.throws(() => assertLinuxVenvPrepareRun(linuxRun.replace(`&& "$py" -I -c '${VENV_VERIFY_CODE}'`, '&& true'), 'mut-hit'), /命中段/);
  const linuxLastVerify = linuxRun.lastIndexOf(`"$py" -I -c '${VENV_VERIFY_CODE}'`);
  assert.throws(() => assertLinuxVenvPrepareRun(`${linuxRun.slice(0, linuxLastVerify)}true${linuxRun.slice(linuxLastVerify + `"$py" -I -c '${VENV_VERIFY_CODE}'`.length)}`, 'mut-post'), /二次 import 验真/);
  const linuxNoUvIdx = linuxRun.lastIndexOf('else "$py" -m pip install --require-hashes -r requirements.lock; fi');
  assert.throws(() => assertLinuxVenvPrepareRun(`${linuxRun.slice(0, linuxNoUvIdx)}else "$py" -m pip install -r requirements.lock; fi${linuxRun.slice(linuxNoUvIdx + 'else "$py" -m pip install --require-hashes -r requirements.lock; fi'.length)}`, 'mut-hash'), /无 uv 回退 pip/);

  // Windows 反变异：1) 删命中验真 2) 删重建后二次验真 3) 托管无 uv 回退删 --require-hashes
  const winFirstVerify = winRun.indexOf('& $py -I -c $verifyCode');
  assert.throws(() => assertWindowsVenvPrepareRun(`${winRun.slice(0, winFirstVerify)}# removed${winRun.slice(winFirstVerify + '& $py -I -c $verifyCode'.length)}`), /命中段/);
  const winLastVerify = winRun.lastIndexOf('& $py -I -c $verifyCode');
  assert.throws(() => assertWindowsVenvPrepareRun(`${winRun.slice(0, winLastVerify)}# removed${winRun.slice(winLastVerify + '& $py -I -c $verifyCode'.length)}`), /二次 import 验真/);
  const winNoUvIdx = winRun.lastIndexOf('else { & $py -m pip install --require-hashes -r requirements.lock }');
  assert.throws(() => assertWindowsVenvPrepareRun(`${winRun.slice(0, winNoUvIdx)}else { & $py -m pip install -r requirements.lock }${winRun.slice(winNoUvIdx + 'else { & $py -m pip install --require-hashes -r requirements.lock }'.length)}`), /无 uv 回退 pip/);
});

test('ci.yml：Linux Python 整目录缓存按锁文件与平台分键、命中先验真且失败清空重装；WonderX 字体子集按全部输入分键并 Fail-Closed 复核', () => {
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });
  const cacheAction = 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9';
  const venvKey = "venv-ci-v1-${{ runner.os }}-${{ runner.arch }}-${{ steps.image.outputs.version }}-${{ steps.py.outputs.python-version }}-${{ hashFiles('requirements.lock', 'requirements.txt', 'requirements.in') }}";
  const fontKey = "font-subsets-v1-${{ runner.os }}-${{ runner.arch }}-${{ steps.py.outputs.python-version }}-${{ hashFiles('tools/fonts/subset.mjs', 'tools/fonts/lock.mjs', 'tools/fonts/sfnt.mjs', 'core/foundation/film-json.mjs', 'engine/style/fonts.js', 'fonts/fonts.lock.json', 'fonts/licenses/**', 'requirements.lock', 'films/wonderx-m0/**', 'films/wonderx/**') }}";
  const venvScripts = [];
  for (const jobName of ['unit-matrix', 'unit-node24', 'check', 'render']) {
    const steps = parsed.jobs[jobName].steps;
    const setup = steps.find(s => String(s.uses).startsWith('actions/setup-python@'));
    const cache = steps.find(s => s.id === 'venv_cache');
    const prepare = steps.find(s => s.id === 'venv');
    assert.ok(setup && cache && prepare, `${jobName} 缺 setup-python、venv_cache 或 venv 步骤`);
    assert.ok(steps.indexOf(setup) < steps.indexOf(cache) && steps.indexOf(cache) < steps.indexOf(prepare), `${jobName} 必须按 setup-python → cache → 验真/安装排序`);
    // 镜像版本只能经步骤输出传进缓存键：${{ env.ImageVersion }} 不含 Runner OS 进程环境变量，线上实测恒求为空串
    const imageSteps = steps.filter(s => s.id === 'image');
    assert.equal(imageSteps.length, 1, `${jobName} 必须恰有一步 id: image（重复定义会让后一步的输出覆盖前一步）`);
    const image = imageSteps[0];
    assert.equal(image.if, "runner.environment != 'self-hosted'", `${jobName} 的镜像版本步骤须与 venv_cache 同条件，面向全部托管 runner`);
    assert.match(String(image.run), /echo "version=\$ImageVersion" >> "\$GITHUB_OUTPUT"/, `${jobName} 的镜像版本必须经 $GITHUB_OUTPUT 写成步骤输出`);
    assert.ok(steps.indexOf(image) < steps.indexOf(cache), `${jobName} 的镜像版本步骤必须排在 venv_cache 之前`);
    assert.equal(cache.uses, cacheAction, `${jobName} 的 actions/cache 必须锁定指定 40 位 commit SHA`);
    assert.equal(cache.if, "runner.environment != 'self-hosted'", `${jobName} 云端缓存不得写自托管环境`);
    assert.equal(cache.with?.path, '${{ runner.temp }}/.venv-ci', `${jobName} 虚拟环境必须位于仓外 runner.temp`);
    assert.equal(cache.with?.key, venvKey, `${jobName} 缓存键必须含 schema、OS、架构、runner 镜像版本、Python 版本与依赖锁定哈希`);
    assert.match(cache.with?.key, /\$\{\{ steps\.image\.outputs\.version \}\}/, `${jobName} 缓存键须带 runner 镜像版本（经步骤输出），镜像升级后不得复用旧虚拟环境`);
    assert.doesNotMatch(cache.with?.key, /env\.ImageVersion/, `${jobName} 缓存键不得再用恒为空的 env.ImageVersion 表达式`);
    assert.match(cache.with?.key, /hashFiles\('requirements\.lock', 'requirements\.txt', 'requirements\.in'\)/, `${jobName} 缺 requirements.lock 时仍须按 requirements.txt / requirements.in 分键`);
    assert.equal(prepare.env?.VENV_CACHE_HIT, '${{ steps.venv_cache.outputs.cache-hit }}');
    assertLinuxVenvPrepareRun(prepare.run, jobName);
    for (const step of steps.filter(s => s.env?.BEIMING_PY)) assert.equal(step.env.BEIMING_PY, '${{ steps.venv.outputs.python-path }}', `${jobName} 后续步骤必须使用验真后的虚拟环境`);
    venvScripts.push(prepare.run);
    if (process.platform !== 'win32') {
      const syntax = spawnSync('bash', ['-n'], { input: prepare.run, encoding: 'utf8' });
      assert.equal(syntax.status, 0, `${jobName} Python 准备脚本语法错误：${syntax.stderr}`);
    }
  }
  assert.equal(new Set(venvScripts).size, 1, '四个 Linux 作业的 Python 缓存验真与安装口径不得漂移');
  assert.doesNotMatch(read('.github/workflows/ci.yml'), /\$\{\{ env\.ImageVersion \}\}/, 'ci.yml 里不得再出现恒求为空串的 env.ImageVersion 表达式（Runner OS 进程环境变量不在 GHA 表达式的 env 里）');

  // windows-paths-matrix 对等补齐 .venv-ci 缓存 + import 验真 fail-closed + needs_python 门控
  {
    const steps = parsed.jobs['windows-paths-matrix'].steps;
    const setup = steps.find(s => String(s.uses).startsWith('actions/setup-python@'));
    const imageSteps = steps.filter(s => s.id === 'image');
    const cache = steps.find(s => s.id === 'venv_cache');
    const prepare = steps.find(s => s.id === 'venv');
    assert.ok(setup && cache && prepare, 'windows-paths-matrix 缺 setup-python、venv_cache 或 venv 步骤');
    assert.equal(imageSteps.length, 1, 'windows-paths-matrix 必须恰有一步 id: image');
    const image = imageSteps[0];
    assert.ok(steps.indexOf(setup) < steps.indexOf(image) && steps.indexOf(image) < steps.indexOf(cache) && steps.indexOf(cache) < steps.indexOf(prepare), 'windows-paths-matrix 必须按 setup-python → image → venv_cache → venv 排序');
    assert.equal(setup.if, 'matrix.needs_python != false', 'windows-paths-matrix setup-python 须由 matrix.needs_python != false 门控');
    assert.equal(image.if, "runner.environment != 'self-hosted' && matrix.needs_python != false", 'windows-paths-matrix image 步骤须排除自托管且按 matrix.needs_python != false 门控');
    assert.match(String(image.run), /\$env:ImageVersion[\s\S]*version=\$v[\s\S]*\$env:GITHUB_OUTPUT/, 'windows-paths-matrix 镜像版本须从 $env:ImageVersion 写入 $env:GITHUB_OUTPUT');
    assert.equal(cache.uses, cacheAction, 'windows-paths-matrix 的 actions/cache 必须锁定指定 40 位 commit SHA');
    assert.equal(cache.if, "runner.environment != 'self-hosted' && matrix.needs_python != false", 'windows-paths-matrix .venv-ci 缓存须排除自托管且按 matrix.needs_python != false 门控');
    assert.equal(cache.with?.path, '${{ runner.temp }}/.venv-ci', 'windows-paths-matrix 虚拟环境必须位于仓外 runner.temp');
    assert.equal(cache.with?.key, venvKey, 'windows-paths-matrix 缓存键必须含 schema、OS、架构、runner 镜像版本、Python 版本与依赖锁定哈希');
    assert.equal(cache.with?.['restore-keys'], undefined, 'windows-paths-matrix .venv-ci 缓存严禁配置模糊 restore-keys');
    assert.equal(prepare.if, 'matrix.needs_python != false', 'windows-paths-matrix venv 准备步骤须按 matrix.needs_python != false 门控');
    assert.equal(prepare.env?.SETUP_PY, '${{ steps.py.outputs.python-path }}');
    assert.equal(prepare.env?.VENV_CACHE_HIT, '${{ steps.venv_cache.outputs.cache-hit }}');
    assert.equal(prepare.env?.RUNNER_ENVIRONMENT, '${{ runner.environment }}');
    assertWindowsVenvPrepareRun(prepare.run);
    for (const step of steps.filter(s => s.env?.BEIMING_PY)) {
      assert.equal(step.env.BEIMING_PY, '${{ steps.venv.outputs.python-path }}', `windows-paths-matrix 后续步骤（${step.name}）必须使用验真后的 .venv-ci 解释器`);
    }
    if (process.platform === 'win32') {
      const parseCheck = spawnSync('pwsh', [
        '-NoLogo', '-NoProfile', '-Command',
        '$errs = $null; [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$errs); if ($errs -and $errs.Count -gt 0) { $errs | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }',
      ], { input: `${image.run}\n${prepare.run}`, encoding: 'utf8' });
      assert.equal(parseCheck.status, 0, `windows-paths-matrix PowerShell 脚本语法错误：${parseCheck.stderr}`);
    }
  }

  const fontConditions = {
    'unit-matrix': "runner.environment != 'self-hosted' && (matrix.part == 'tests-media' || matrix.part == 'tests-rest-a' || matrix.part == 'tests-rest-b' || matrix.part == 'tests-rest-c')",
    render: "runner.environment != 'self-hosted' && (matrix.part == 'tests-rest-a' || matrix.part == 'tests-rest-b' || matrix.part == 'tests-render-env' || matrix.part == 'tests-engine-a' || matrix.part == 'tests-engine-b' || matrix.part == 'tests-beiming-a')",
  };
  for (const [jobName, condition] of Object.entries(fontConditions)) {
    const steps = parsed.jobs[jobName].steps;
    const cache = steps.find(s => s.id === 'font_subsets');
    assert.ok(cache, `${jobName} 缺 WonderX 字体子集缓存`);
    assert.equal(cache.uses, cacheAction);
    assert.equal(cache.if, condition);
    assert.equal(cache.with?.path, 'films/wonderx-m0/fonts\nfilms/wonderx/fonts\n');
    assert.equal(cache.with?.key, fontKey, `${jobName} 字体缓存键必须覆盖生成器、依赖、字体清单、锁文件与两部作品全部输入`);
    const generators = steps.filter(s => s.run?.includes('tools/fonts/subset.mjs'));
    assert.ok(generators.length > 0 && generators.every(s => steps.indexOf(s) > steps.indexOf(cache)), `${jobName} 字体生成必须排在缓存恢复后`);
    for (const step of generators) {
      assert.equal(step.env?.FONT_SUBSET_CACHE_HIT, '${{ steps.font_subsets.outputs.cache-hit }}');
      assert.match(step.run, /\[ "\$FONT_SUBSET_CACHE_HIT" = "true" \] && node tools\/fonts\/subset\.mjs "\$film" --check/, `${jobName} 命中后必须逐作品核对清单、码位、文件存在与 sha256`);
      assert.match(step.run, /node tools\/fonts\/subset\.mjs "\$film"\n\s+node tools\/fonts\/subset\.mjs "\$film" --check/, `${jobName} 重新生成后也必须复核，不得盲信产物`);
      if (process.platform !== 'win32') assert.equal(spawnSync('bash', ['-n'], { input: step.run, encoding: 'utf8' }).status, 0, `${jobName} 字体脚本语法错误`);
    }
  }
});

test('ci.yml：Linux Python 虚拟环境与 WonderX 字体子集缓存守卫在隔离临时目录里实跑（暖命中 / 残缺重建 / uv 与 pip 兜底 / 自托管分支）', () => {
  if (process.platform === 'win32') return;   // 实跑依赖 bash 与 POSIX shim
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });
  const unitSteps = parsed.jobs['unit-matrix'].steps;
  const venvRun = unitSteps.find(s => s.id === 'venv')?.run;
  const fontRun = unitSteps.find(s => s.name === '生成测试所需的演示字体')?.run;
  assert.ok(venvRun && fontRun, 'unit-matrix 缺 id: venv 或字体子集生成步骤');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-ci-shim-'));
  try {
    const shimBin = path.join(tmp, 'bin');
    fs.mkdirSync(shimBin, { recursive: true });
    const write = (file, body) => { fs.writeFileSync(file, body, { mode: 0o755 }); fs.chmodSync(file, 0o755); };

    // 假 Python：-m venv 建出同款解释器、-m pip 记账、-I -c 验真只看解释器所在虚拟环境里有没有 .broken 标记
    const pyShim = path.join(tmp, 'mock-python');
    write(pyShim, [
      '#!/bin/sh',
      'if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then',
      '  mkdir -p "$3/bin"',
      '  cp "$0" "$3/bin/python"',
      '  chmod +x "$3/bin/python"',
      '  exit 0',
      'fi',
      'if [ "$1" = "-m" ] && [ "$2" = "pip" ]; then',
      '  shift 2',
      '  echo "pip $*" >> "$BM_SHIM_LOG"',
      '  exit 0',
      'fi',
      'if [ "$1" = "-I" ] && [ "$2" = "-c" ]; then',
      '  if [ -f "$(dirname "$0")/../.broken" ]; then exit 1; fi',
      '  exit 0',
      'fi',
      'echo "意外的 python 参数：$*" >&2',
      'exit 9',
      '',
    ].join('\n'));
    const uvShim = path.join(shimBin, 'uv');
    write(uvShim, '#!/bin/sh\necho "uv $*" >> "$BM_SHIM_LOG"\nexit 0\n');
    // 假 node：记下每次调用；--check 的成败由控制目录里该作品的「前 N 次失败」计数决定
    const nodeShim = path.join(shimBin, 'node');
    write(nodeShim, [
      '#!/bin/sh',
      'echo "node $*" >> "$BM_SHIM_LOG"',
      'film=""',
      'for a in "$@"; do case "$a" in films/*) film="$a" ;; esac; done',
      'key=$(echo "$film" | tr / _)',
      'case "$*" in',
      '  *fetch.mjs*) exit 0 ;;',
      '  *--check*)',
      '    cnt="$BM_SHIM_CTRL/$key.cnt"; n=0; [ -f "$cnt" ] && n=$(cat "$cnt")',
      '    n=$((n + 1)); echo "$n" > "$cnt"',
      '    fail=0; [ -f "$BM_SHIM_CTRL/$key.fail" ] && fail=$(cat "$BM_SHIM_CTRL/$key.fail")',
      '    if [ "$n" -le "$fail" ]; then exit 1; fi',
      '    exit 0 ;;',
      '  *) exit 0 ;;',
      'esac',
      '',
    ].join('\n'));

    // 隔离 PATH：只留 shim 与一份最小 coreutils 软链，宿主机的 uv / node / python 一律不可见（有无 uv 由测试自己决定）
    const sysBin = path.join(tmp, 'sysbin');
    fs.mkdirSync(sysBin, { recursive: true });
    for (const name of ['rm', 'mkdir', 'cp', 'chmod', 'dirname', 'cat', 'tr', 'sed', 'grep', 'head', 'bash', 'sh']) {
      const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
      if (found) fs.symlinkSync(found, path.join(sysBin, name));
    }
    const bashPath = path.join(sysBin, 'bash');
    const runStep = (script, { cwd, env }) => spawnSync(bashPath, ['-c', script], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${shimBin}${path.delimiter}${sysBin}`, ...env },
    });

    // ---- A. Python 虚拟环境 ----
    const mkWs = name => {
      const ws = path.join(tmp, name);
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(path.join(ws, 'requirements.lock'), '# lock\n');
      fs.writeFileSync(path.join(ws, 'requirements.txt'), '-r requirements.in\n');
      fs.writeFileSync(path.join(ws, 'requirements.in'), 'fonttools\n');
      return ws;
    };
    const venvEnv = (ws, extra = {}) => {
      const runnerTemp = path.join(ws, 'runner-temp');
      fs.mkdirSync(runnerTemp, { recursive: true });
      const log = path.join(ws, 'calls.log');
      const out = path.join(ws, 'github-output');
      fs.writeFileSync(log, '');
      fs.writeFileSync(out, '');
      return {
        runnerTemp, log, out,
        env: {
          SETUP_PY: pyShim, RUNNER_TEMP: runnerTemp, GITHUB_OUTPUT: out,
          BM_SHIM_LOG: log, VENV_CACHE_HIT: 'false', RUNNER_ENVIRONMENT: 'github-hosted', ...extra,
        },
      };
    };
    const venvOf = runnerTemp => path.join(runnerTemp, '.venv-ci');

    // A1 暖命中：已验真的虚拟环境原样复用，不清空也不重装
    {
      const ws = mkWs('venv-warm'), { runnerTemp, log, out, env } = venvEnv(ws, { VENV_CACHE_HIT: 'true' });
      const py = path.join(venvOf(runnerTemp), 'bin', 'python');
      fs.mkdirSync(path.dirname(py), { recursive: true });
      fs.copyFileSync(pyShim, py);
      fs.chmodSync(py, 0o755);
      const sentinel = path.join(venvOf(runnerTemp), 'warm-sentinel');
      fs.writeFileSync(sentinel, 'warm\n');
      const r = runStep(venvRun, { cwd: ws, env });
      assert.equal(r.status, 0, `暖命中应成功：${r.stdout}${r.stderr}`);
      assert.equal(fs.readFileSync(log, 'utf8'), '', '暖命中不得触发任何 pip / uv 安装');
      assert.equal(fs.existsSync(sentinel), true, '暖命中不得清空已验真的虚拟环境');
      assert.match(fs.readFileSync(out, 'utf8'), new RegExp(`^python-path=${py.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    }

    // A2 残缺缓存：验真不过必须告警、清空重建并按锁文件哈希安装（uv 在场走 uv）
    {
      const ws = mkWs('venv-broken'), { runnerTemp, log, env } = venvEnv(ws, { VENV_CACHE_HIT: 'true' });
      const py = path.join(venvOf(runnerTemp), 'bin', 'python');
      fs.mkdirSync(path.dirname(py), { recursive: true });
      fs.copyFileSync(pyShim, py);
      fs.chmodSync(py, 0o755);
      const sentinel = path.join(venvOf(runnerTemp), 'stale-sentinel');
      fs.writeFileSync(sentinel, 'stale\n');
      fs.writeFileSync(path.join(venvOf(runnerTemp), '.broken'), 'x');
      const r = runStep(venvRun, { cwd: ws, env });
      assert.equal(r.status, 0, `残缺重建应成功：${r.stdout}${r.stderr}`);
      assert.match(r.stdout + r.stderr, /::warning::Python 虚拟环境缓存缺失或不可用/);
      assert.equal(fs.existsSync(sentinel), false, '残缺缓存必须先清空再重建');
      const calls = fs.readFileSync(log, 'utf8');
      assert.match(calls, /^uv pip install --python .* --require-hashes -r requirements\.lock$/m, '有 uv 时按锁文件哈希装');
      assert.doesNotMatch(calls, /^pip /m, '有 uv 时不再走 pip');
    }

    // A3 pip 兜底：PATH 上没有 uv 时退回 python -m pip（同样按哈希）
    {
      const ws = mkWs('venv-pip'), { log, env } = venvEnv(ws, { VENV_CACHE_HIT: 'false' });
      fs.rmSync(path.join(shimBin, 'uv'), { force: true });
      const r = runStep(venvRun, { cwd: ws, env });
      assert.equal(r.status, 0, `pip 兜底应成功：${r.stdout}${r.stderr}`);
      assert.match(fs.readFileSync(log, 'utf8'), /^pip install --require-hashes -r requirements\.lock$/m, '无 uv 时退回 pip 并保持哈希安装');
      write(uvShim, '#!/bin/sh\necho "uv $*" >> "$BM_SHIM_LOG"\nexit 0\n');
    }

    // A4 缺 requirements.lock：退回 requirements.txt，且无哈希要求
    {
      const ws = mkWs('venv-nolock'), { log, env } = venvEnv(ws, { VENV_CACHE_HIT: 'false' });
      fs.rmSync(path.join(ws, 'requirements.lock'));
      const r = runStep(venvRun, { cwd: ws, env });
      assert.equal(r.status, 0, `无锁文件应成功：${r.stdout}${r.stderr}`);
      assert.match(fs.readFileSync(log, 'utf8'), /^uv pip install --python .* -r requirements\.txt$/m);
    }

    // A5 自托管分支：直接用 setup-python 解释器哈希安装，绝不碰 runner.temp 下的 .venv-ci
    {
      const ws = mkWs('venv-selfhosted'), { runnerTemp, log, out, env } = venvEnv(ws, { RUNNER_ENVIRONMENT: 'self-hosted', VENV_CACHE_HIT: 'true' });
      const r = runStep(venvRun, { cwd: ws, env });
      assert.equal(r.status, 0, `自托管分支应成功：${r.stdout}${r.stderr}`);
      assert.equal(fs.existsSync(venvOf(runnerTemp)), false, '自托管不得创建或写入 .venv-ci');
      assert.match(fs.readFileSync(log, 'utf8'), /^pip install --require-hashes -r requirements\.lock$/m);
      assert.match(fs.readFileSync(out, 'utf8'), new RegExp(`^python-path=${pyShim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    }

    // ---- B. WonderX 字体子集缓存守卫 ----
    const fontWs = name => {
      const ws = path.join(tmp, name);
      for (const film of ['films/wonderx-m0', 'films/wonderx']) fs.mkdirSync(path.join(ws, film, 'fonts'), { recursive: true });
      const log = path.join(ws, 'calls.log');
      const ctrl = path.join(ws, 'ctrl');
      fs.mkdirSync(ctrl, { recursive: true });
      fs.writeFileSync(log, '');
      return { ws, log, ctrl, env: { FONT_SUBSET_CACHE_HIT: 'true', BM_SHIM_LOG: log, BM_SHIM_CTRL: ctrl } };
    };
    const calls = log => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);

    // B1 暖命中：逐作品 --check 通过即复用，不取原始字体也不重新生成
    {
      const { ws, log, env } = fontWs('font-warm');
      const r = runStep(fontRun, { cwd: ws, env });
      assert.equal(r.status, 0, `暖命中应成功：${r.stdout}${r.stderr}`);
      assert.deepEqual(calls(log), [
        'node tools/fonts/subset.mjs films/wonderx-m0 --check',
        'node tools/fonts/subset.mjs films/wonderx --check',
      ], '暖命中只允许两次 --check');
      assert.match(r.stdout, /复用已验真的字体子集：films\/wonderx-m0/);
      assert.match(r.stdout, /复用已验真的字体子集：films\/wonderx/);
    }

    // B2 残缺缓存：--check 不过必须告警并重新生成，生成后还要再复核一次；原始字体只取一次
    {
      const { ws, log, ctrl, env } = fontWs('font-broken');
      fs.writeFileSync(path.join(ctrl, 'films_wonderx.fail'), '1');
      const r = runStep(fontRun, { cwd: ws, env });
      assert.equal(r.status, 0, `残缺重建应成功：${r.stdout}${r.stderr}`);
      assert.match(r.stdout + r.stderr, /::warning::字体子集缓存不完整，重新生成：films\/wonderx/);
      assert.deepEqual(calls(log), [
        'node tools/fonts/subset.mjs films/wonderx-m0 --check',
        'node tools/fonts/subset.mjs films/wonderx --check',
        'node tools/fonts/fetch.mjs --only barlow-condensed-black,manrope,noto-serif-cjk-sc,noto-sans-cjk-sc',
        'node tools/fonts/subset.mjs films/wonderx',
        'node tools/fonts/subset.mjs films/wonderx --check',
      ], '残缺作品必须重新生成并复核，原始字体只取一次');
    }

    // B3 冷启动：缓存未命中时不做命中复核，直接取字体、生成并复核
    {
      const { ws, log, env } = fontWs('font-cold');
      const r = runStep(fontRun, { cwd: ws, env: { ...env, FONT_SUBSET_CACHE_HIT: 'false' } });
      assert.equal(r.status, 0, `冷启动应成功：${r.stdout}${r.stderr}`);
      assert.deepEqual(calls(log), [
        'node tools/fonts/fetch.mjs --only barlow-condensed-black,manrope,noto-serif-cjk-sc,noto-sans-cjk-sc',
        'node tools/fonts/subset.mjs films/wonderx-m0',
        'node tools/fonts/subset.mjs films/wonderx-m0 --check',
        'node tools/fonts/subset.mjs films/wonderx',
        'node tools/fonts/subset.mjs films/wonderx --check',
      ], '冷启动按 fetch → 生成 → 复核逐作品执行');
    }

    // B4 生成后复核仍不过：set -euo pipefail 必须让整步失败，不得当作绿灯
    {
      const { ws, ctrl, env } = fontWs('font-still-broken');
      fs.writeFileSync(path.join(ctrl, 'films_wonderx.fail'), '9');
      const r = runStep(fontRun, { cwd: ws, env });
      assert.notEqual(r.status, 0, '生成后复核仍失败必须让步骤失败');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ci.yml：Windows Python .venv-ci 缓存守卫在 win32 pwsh 隔离临时目录里实跑（暖命中 / .broken 重建 / 无 uv 回退 pip / 缺锁回退 / 自托管分支 / 重建后验真失败 Fail-Closed）', () => {
  if (process.platform !== 'win32') return;   // 实跑依赖 Windows pwsh 与原生 PE shim（windows-paths-matrix 真跑；非 win32 由上方三段静态+反变异守卫覆盖）
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });
  const venvRun = parsed.jobs['windows-paths-matrix'].steps.find(s => s.id === 'venv')?.run;
  assert.ok(venvRun, 'windows-paths-matrix 缺 id: venv 步骤');

  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const csc = ['Framework64', 'Framework']
    .map(dir => path.win32.join(sysRoot, 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe'))
    .find(p => fs.existsSync(p));
  assert.ok(csc, 'Windows 测试环境缺少 .NET Framework 4 csc.exe，无法编译原生 python.exe / uv.exe shim');

  const pwshLookup = spawnSync('where.exe', ['pwsh'], { encoding: 'utf8' });
  const pwshExe = pwshLookup.status === 0
    ? pwshLookup.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean)
    : 'pwsh';

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-ci-win-venv-'));
  try {
    const shimBin = path.join(tmp, 'bin');
    fs.mkdirSync(shimBin, { recursive: true });
    const ps1Path = path.join(tmp, 'prepare-venv.ps1');
    fs.writeFileSync(ps1Path, venvRun, 'utf8');

    const pyCs = path.join(tmp, 'mock-python.cs');
    const pyShim = path.join(tmp, 'mock-python.exe');
    fs.writeFileSync(pyCs, [
      'using System;',
      'using System.IO;',
      'using System.Reflection;',
      'class MockPy {',
      '  static int Main(string[] args) {',
      '    string self = Assembly.GetExecutingAssembly().Location;',
      '    string log = Environment.GetEnvironmentVariable("BM_SHIM_LOG");',
      '    if (args.Length >= 3 && args[0] == "-m" && args[1] == "venv") {',
      '      string scripts = Path.Combine(args[2], "Scripts");',
      '      Directory.CreateDirectory(scripts);',
      '      File.Copy(self, Path.Combine(scripts, "python.exe"), true);',
      '      return 0;',
      '    }',
      '    if (args.Length >= 2 && args[0] == "-m" && args[1] == "pip") {',
      '      string rest = string.Join(" ", args, 2, args.Length - 2);',
      '      if (!string.IsNullOrEmpty(log)) File.AppendAllText(log, "pip " + rest + "\\n");',
      '      return 0;',
      '    }',
      '    if (args.Length >= 3 && args[0] == "-I" && args[1] == "-c") {',
      '      if (Environment.GetEnvironmentVariable("BM_SHIM_FAIL_VERIFY") == "1") return 1;',
      '      string scriptsDir = Path.GetDirectoryName(self);',
      '      string venvDir = string.IsNullOrEmpty(scriptsDir) ? "" : Path.GetDirectoryName(scriptsDir);',
      '      if (!string.IsNullOrEmpty(venvDir) && File.Exists(Path.Combine(venvDir, ".broken"))) return 1;',
      '      if (!string.IsNullOrEmpty(log)) File.AppendAllText(log, "verify\\n");',
      '      return 0;',
      '    }',
      '    Console.Error.WriteLine("unexpected python args: " + string.Join(" ", args));',
      '    return 9;',
      '  }',
      '}',
      '',
    ].join('\n'), 'utf8');
    const compPy = spawnSync(csc, ['/nologo', '/target:exe', `/out:${pyShim}`, pyCs], { encoding: 'utf8' });
    assert.equal(compPy.status, 0, `编译 mock-python.exe 失败：${compPy.stdout}${compPy.stderr}`);

    const uvCs = path.join(tmp, 'mock-uv.cs');
    const uvShim = path.join(shimBin, 'uv.exe');
    const uvBackup = path.join(tmp, 'mock-uv.exe');
    fs.writeFileSync(uvCs, [
      'using System;',
      'using System.IO;',
      'class MockUv {',
      '  static int Main(string[] args) {',
      '    string log = Environment.GetEnvironmentVariable("BM_SHIM_LOG");',
      '    if (!string.IsNullOrEmpty(log)) File.AppendAllText(log, "uv " + string.Join(" ", args) + "\\n");',
      '    return 0;',
      '  }',
      '}',
      '',
    ].join('\n'), 'utf8');
    const compUv = spawnSync(csc, ['/nologo', '/target:exe', `/out:${uvBackup}`, uvCs], { encoding: 'utf8' });
    assert.equal(compUv.status, 0, `编译 mock-uv.exe 失败：${compUv.stdout}${compUv.stderr}`);
    fs.copyFileSync(uvBackup, uvShim);

    // 剔除宿主机 PATH 中含 uv 可执行文件的目录，并按大小写无关去除原 PATH 键避免重复注入
    const baseWinEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path'));
    const strippedPath = (process.env.PATH || process.env.Path || '')
      .split(path.delimiter)
      .filter(Boolean)
      .filter(dir => !['uv.exe', 'uv.cmd', 'uv.bat', 'uv.ps1'].some(bin => {
        try { return fs.existsSync(path.join(dir, bin)); } catch { return false; }
      }))
      .join(path.delimiter);
    const runPwsh = ({ cwd, env }) => spawnSync(pwshExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', ps1Path], {
      cwd,
      encoding: 'utf8',
      env: { ...baseWinEnv, PATH: `${shimBin}${path.delimiter}${strippedPath}`, ...env },
    });
    const readLines = file => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n').filter(Boolean);
    const mkWs = name => {
      const ws = path.join(tmp, name);
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(path.join(ws, 'requirements.lock'), '# lock\n');
      fs.writeFileSync(path.join(ws, 'requirements.txt'), '-r requirements.in\n');
      return ws;
    };
    const venvEnv = (ws, extra = {}) => {
      const runnerTemp = path.join(ws, 'runner-temp');
      fs.mkdirSync(runnerTemp, { recursive: true });
      const log = path.join(ws, 'calls.log');
      const out = path.join(ws, 'github-output');
      fs.writeFileSync(log, '');
      fs.writeFileSync(out, '');
      return {
        runnerTemp, log, out,
        env: {
          SETUP_PY: pyShim, RUNNER_TEMP: runnerTemp, GITHUB_OUTPUT: out,
          BM_SHIM_LOG: log, VENV_CACHE_HIT: 'false', RUNNER_ENVIRONMENT: 'github-hosted', ...extra,
        },
      };
    };
    const venvOf = runnerTemp => path.join(runnerTemp, '.venv-ci');

    // W1 暖命中：已验真的虚拟环境原样复用，不清空也不重装
    {
      const ws = mkWs('win-warm'), { runnerTemp, log, out, env } = venvEnv(ws, { VENV_CACHE_HIT: 'true' });
      const py = path.join(venvOf(runnerTemp), 'Scripts', 'python.exe');
      fs.mkdirSync(path.dirname(py), { recursive: true });
      fs.copyFileSync(pyShim, py);
      const sentinel = path.join(venvOf(runnerTemp), 'warm-sentinel');
      fs.writeFileSync(sentinel, 'warm\n');
      const r = runPwsh({ cwd: ws, env });
      assert.equal(r.status, 0, `Windows 暖命中应成功：${r.stdout}${r.stderr}`);
      const calls = readLines(log);
      assert.deepEqual(calls, ['verify', 'verify'], 'Windows 暖命中只允许命中验真与收口验真，不得触发 pip/uv 安装');
      assert.equal(fs.existsSync(sentinel), true, 'Windows 暖命中不得清空已验真的虚拟环境');
      assert.ok(readLines(out).includes(`python-path=${py}`), `GITHUB_OUTPUT 应写入 python-path=${py}`);
    }

    // W2 残缺缓存（.broken）：验真不过必须告警、清空重建并按锁文件哈希安装（有 uv 走 uv），重建后再二次验真
    {
      const ws = mkWs('win-broken'), { runnerTemp, log, out, env } = venvEnv(ws, { VENV_CACHE_HIT: 'true' });
      const py = path.join(venvOf(runnerTemp), 'Scripts', 'python.exe');
      fs.mkdirSync(path.dirname(py), { recursive: true });
      fs.copyFileSync(pyShim, py);
      const sentinel = path.join(venvOf(runnerTemp), 'stale-sentinel');
      fs.writeFileSync(sentinel, 'stale\n');
      fs.writeFileSync(path.join(venvOf(runnerTemp), '.broken'), 'x');
      const r = runPwsh({ cwd: ws, env });
      assert.equal(r.status, 0, `Windows 残缺重建应成功：${r.stdout}${r.stderr}`);
      assert.match(r.stdout + r.stderr, /::warning::Python 虚拟环境缓存缺失或不可用/);
      assert.equal(fs.existsSync(sentinel), false, 'Windows 残缺缓存必须先清空再重建');
      const calls = readLines(log);
      assert.equal(calls.length, 2, `残缺重建应为「uv 安装 → 二次验真」两步，实际：${calls.join(' | ')}`);
      assert.match(calls[0], /^uv pip install --python .* --require-hashes -r requirements\.lock$/, '有 uv 时按锁文件哈希装');
      assert.equal(calls[1], 'verify', '重建后必须执行二次 import 验真');
      assert.ok(readLines(out).includes(`python-path=${py}`));
    }

    // W3 无 uv 回退 pip：保持 --require-hashes 安装并做二次验真
    {
      const ws = mkWs('win-pip'), { log, env } = venvEnv(ws, { VENV_CACHE_HIT: 'false' });
      fs.rmSync(uvShim, { force: true });
      const r = runPwsh({ cwd: ws, env });
      assert.equal(r.status, 0, `Windows 无 uv 回退 pip 应成功：${r.stdout}${r.stderr}`);
      assert.deepEqual(readLines(log), [
        'pip install --require-hashes -r requirements.lock',
        'verify',
      ], '无 uv 时必须退回 pip --require-hashes 并执行二次验真');
      fs.copyFileSync(uvBackup, uvShim);
    }

    // W4 缺 requirements.lock：退回 requirements.txt
    {
      const ws = mkWs('win-nolock'), { log, env } = venvEnv(ws, { VENV_CACHE_HIT: 'false' });
      fs.rmSync(path.join(ws, 'requirements.lock'));
      const r = runPwsh({ cwd: ws, env });
      assert.equal(r.status, 0, `Windows 无锁文件应成功：${r.stdout}${r.stderr}`);
      const calls = readLines(log);
      assert.equal(calls.length, 2);
      assert.match(calls[0], /^uv pip install --python .* -r requirements\.txt$/);
      assert.equal(calls[1], 'verify');
    }

    // W5 自托管分支：直接用 SETUP_PY 哈希安装，绝不碰 runner.temp/.venv-ci
    {
      const ws = mkWs('win-selfhosted'), { runnerTemp, log, out, env } = venvEnv(ws, { RUNNER_ENVIRONMENT: 'self-hosted', VENV_CACHE_HIT: 'true' });
      const r = runPwsh({ cwd: ws, env });
      assert.equal(r.status, 0, `Windows 自托管分支应成功：${r.stdout}${r.stderr}`);
      assert.equal(fs.existsSync(venvOf(runnerTemp)), false, 'Windows 自托管不得创建 .venv-ci');
      assert.deepEqual(readLines(log), ['pip install --require-hashes -r requirements.lock']);
      assert.ok(readLines(out).includes(`python-path=${pyShim}`));
    }

    // W6 重建后二次验真失败：必须 Fail-Closed 非零退出
    {
      const ws = mkWs('win-postverify-fail'), { log, out, env } = venvEnv(ws, { VENV_CACHE_HIT: 'false', BM_SHIM_FAIL_VERIFY: '1' });
      const r = runPwsh({ cwd: ws, env });
      assert.equal(r.error, undefined, `Windows W6 启动 pwsh 失败：${r.error?.message}`);
      assert.equal(r.status, 1, `Windows 重建后二次验真失败必须精确返回 exit 1：${r.stdout}${r.stderr}`);
      const calls = readLines(log);
      assert.equal(calls.length, 1, `W6 应已走到安装步骤且未记入二次验真成功，实际：${calls.join(' | ')}`);
      assert.match(calls[0], /^uv pip install --python .* --require-hashes -r requirements\.lock$/, 'W6 须已执行按锁文件哈希安装');
      assert.deepEqual(readLines(out), [], 'W6 重建后二次验真失败不得写入 GITHUB_OUTPUT');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('conformance-5090.yml：自托管作业（conformance-5090 与 nightly-rebuild）不得启用 setup-node 云端缓存（含 package-manager-cache: false）', () => {
  const parsed = parseYaml(read('.github/workflows/conformance-5090.yml'), { strict: true, uniqueKeys: true });
  const nodeStepOf = job => job.steps.find(s => String(s.uses).startsWith('actions/setup-node@'));
  for (const jobName of ['conformance-5090', 'nightly-rebuild']) {
    assert.ok(Array.isArray(parsed.jobs[jobName]['runs-on']) && parsed.jobs[jobName]['runs-on'].includes('self-hosted'));
    const sn = nodeStepOf(parsed.jobs[jobName]);
    assert.ok(sn, `${jobName} 需保留 setup-node`);
    assert.equal(sn.with?.cache, undefined, `${jobName} 自托管运行器不得启用 setup-node cache: npm`);
    assert.strictEqual(sn.with?.['package-manager-cache'], false, `${jobName} 自托管运行器须显式设置 package-manager-cache: false`);
  }
});

test('cache-cleanup.yml：同仓 PR 关闭时零检出、最小权限经 gh api -i 精确状态码与手动分页清理缓存；真实模拟执行覆盖正负向全部边界', () => {
  const text = read('.github/workflows/cache-cleanup.yml');
  const parsed = parseYaml(text, { strict: true, uniqueKeys: true });
  assert.deepEqual(parsed.on, { pull_request: { types: ['closed'] } }, '仅在 pull_request closed 触发');
  assert.deepEqual(parsed.permissions, { actions: 'write' }, '最小权限：仅允许 actions: write');
  assert.deepEqual(parsed.concurrency, {
    group: 'cache-cleanup-${{ github.event.pull_request.number }}',
    'cancel-in-progress': false,
  }, 'concurrency 须按 PR 编号分组且不取消进行中清理');
  assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), /contents:\s*write|write-all|actions\/checkout/, '不得申请 contents: write 或调用 actions/checkout');

  const jobNames = Object.keys(parsed.jobs ?? {});
  assert.deepEqual(jobNames, ['cleanup']);
  const job = parsed.jobs.cleanup;
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.equal(job['timeout-minutes'], 5);
  assert.equal(job.if, 'github.event.pull_request.head.repo.full_name == github.repository', '必须有 fail-closed 同仓 PR 守卫');
  assert.equal(job.steps.length, 1);
  assert.ok(job.steps.every(s => !s.uses), '零 uses 步骤（零检出）');

  const [step] = job.steps;
  assert.deepEqual(step.env, {
    GH_TOKEN: '${{ github.token }}',
    REPO_FULL_NAME: '${{ github.repository }}',
    PR_NUMBER: '${{ github.event.pull_request.number }}',
  }, '外部上下文须全经 env 传入且不遮蔽平台保留 GITHUB_* 变量');
  assert.doesNotMatch(step.run, /\$\{\{/, 'run 脚本内禁止出现任何 ${{ ... }} 展开');
  assert.doesNotMatch(step.run, /\bdeclare\s+-[a-zA-Z]*A\b/, 'run 脚本须兼容 macOS 系统 Bash 3.2，禁止使用 Bash 4+ 关联数组 declare -A');
  assert.doesNotMatch(step.run, /--paginate/, '禁止依赖 --paginate，须手动分页校验每页状态与 .actions_caches 数组');
  assert.doesNotMatch(step.run, /\bjq\b/, 'run 脚本不得依赖外部 jq，须用内置 node 解析 JSON');
  assert.doesNotMatch(text, /\bBEIMING_[A-Z0-9_]+/, 'cache-cleanup.yml 不得引入未登记 BEIMING_* 环境变量');
  assert.match(step.run, /CACHE_CLEANUP_MAX_PAGES:-50\}/, '分页循环须设默认最大页数上限 50');
  assert.match(step.run, /\bgh api -i\b/, '须使用 gh api -i 解析真实 HTTP 状态码');

  if (process.platform === 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-cache-cleanup-'));
  try {
    const emptyDir = path.join(tmp, 'empty-cwd');
    const mockBin = path.join(tmp, 'mock-bin');
    fs.mkdirSync(emptyDir, { recursive: true });
    fs.mkdirSync(mockBin, { recursive: true });
    // 阻断外部 jq：确保无 jq 环境也能全量通过
    fs.writeFileSync(path.join(mockBin, 'jq'), '#!/bin/sh\necho "jq must not be called" >&2\nexit 99\n', { mode: 0o755 });
    // mock gh CLI：校验 -i，按 fixture 文件输出真实 HTTP 状态行 + 空行 + JSON 响应体
    fs.writeFileSync(path.join(mockBin, 'gh'), `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$MOCK_GH_LOG"
case " $* " in
  *" -i "*) ;;
  *) echo "missing -i flag: $*" >&2; exit 2 ;;
esac
case " $* " in
  *" -X GET "*)
    page="$(printf '%s' "$*" | sed -n 's/.*[?&]page=\\([0-9][0-9]*\\).*/\\1/p')"
    f="$MOCK_CASE_DIR/get-\${page:-1}.resp"
    [ -f "$f" ] || f="$MOCK_CASE_DIR/get.resp"
    cat "$f"
    if [ -f "$f.err" ]; then cat "$f.err" >&2; fi
    rc=0; [ -f "$f.rc" ] && rc="$(cat "$f.rc")"
    exit "$rc"
    ;;
  *" -X DELETE "*)
    last=""
    for arg in "$@"; do last="$arg"; done
    id="\${last##*/}"
    f="$MOCK_CASE_DIR/del-\${id}.resp"
    [ -f "$f" ] || f="$MOCK_CASE_DIR/del.resp"
    if [ -f "$f" ]; then
      cat "$f"
      if [ -f "$f.err" ]; then cat "$f.err" >&2; fi
      rc=0; [ -f "$f.rc" ] && rc="$(cat "$f.rc")"
      exit "$rc"
    fi
    printf 'HTTP/2.0 204 No Content\\r\\n\\r\\n'
    exit 0
    ;;
  *) echo "unexpected gh args: $*" >&2; exit 2 ;;
esac
`, { mode: 0o755 });

    const httpResp = (status, body = '', prefix = '', extraHeaders = '') => `${prefix}HTTP/2.0 ${status}\r\nContent-Type: application/json\r\n${extraHeaders}\r\n${body}`;
    const nextLinkHdr = (nextPage, pr = 42) => `Link: <https://api.github.com/repos/owner/repo/actions/caches?ref=refs%2Fpull%2F${pr}%2Fmerge&per_page=100&page=${nextPage}>; rel="next", <https://api.github.com/repos/owner/repo/actions/caches?ref=refs%2Fpull%2F${pr}%2Fmerge&per_page=100&page=${nextPage}>; rel="last"\r\n`;
    const cachesJson = ids => JSON.stringify({ total_count: ids.length, actions_caches: ids.map(id => ({ id })) });
    const runCase = (name, fixtures = {}, overrides = {}) => {
      const caseDir = path.join(tmp, `case-${name}`);
      fs.mkdirSync(caseDir, { recursive: true });
      for (const [k, v] of Object.entries(fixtures)) fs.writeFileSync(path.join(caseDir, k), String(v));
      const logFile = path.join(caseDir, 'gh.log');
      const env = {
        PATH: `${mockBin}:${path.dirname(process.execPath)}:${process.env.PATH || ''}`,
        GH_TOKEN: 'mock-token',
        REPO_FULL_NAME: 'owner/repo',
        PR_NUMBER: '42',
        MOCK_GH_LOG: logFile,
        MOCK_CASE_DIR: caseDir,
        ...overrides,
      };
      const r = spawnSync('bash', ['-c', step.run], { cwd: emptyDir, env, encoding: 'utf8' });
      const calls = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : [];
      return { ...r, calls };
    };

    // 1) 多条缓存（含重复 ID、子串 ID 101/10、100 Continue 预响应头）与第二组 PR 编号 107（零硬编码）
    const rMulti = runCase('multi', { 'get-1.resp': httpResp('200 OK', cachesJson([101, 102, 101, 10]), 'HTTP/1.1 100 Continue\r\n\r\n') });
    assert.equal(rMulti.status, 0, `多条缓存应成功删除：${rMulti.stdout} ${rMulti.stderr}`);
    assert.deepEqual(rMulti.calls, [
      'api -i -X GET /repos/owner/repo/actions/caches?ref=refs%2Fpull%2F42%2Fmerge&per_page=100&page=1',
      'api -i -X DELETE /repos/owner/repo/actions/caches/101',
      'api -i -X DELETE /repos/owner/repo/actions/caches/102',
      'api -i -X DELETE /repos/owner/repo/actions/caches/10',
    ]);
    assert.match(rMulti.stdout, /deleted=3, skipped_404=0/);

    const rPr107 = runCase('pr-107', { 'get-1.resp': httpResp('200 OK', cachesJson([501])) }, { PR_NUMBER: '107' });
    assert.equal(rPr107.status, 0, `PR 107 应正常清理：${rPr107.stdout} ${rPr107.stderr}`);
    assert.equal(rPr107.calls[0], 'api -i -X GET /repos/owner/repo/actions/caches?ref=refs%2Fpull%2F107%2Fmerge&per_page=100&page=1');
    assert.match(rPr107.stdout, /PR #107 .*deleted=1, skipped_404=0/);

    // 2) 空缓存列表与真实跨页分页（按 Link rel="next" 推进：第 1 页带 rel="next"，第 2 页无 rel="next"；整百末页无 rel="next" 不多发 GET）
    const rEmpty = runCase('empty', { 'get-1.resp': httpResp('200 OK', cachesJson([])) });
    assert.equal(rEmpty.status, 0);
    assert.equal(rEmpty.calls.length, 1);

    const page1Ids = Array.from({ length: 100 }, (_, i) => 1000 + i);
    const rPaged = runCase('paged-ok', {
      'get-1.resp': httpResp('200 OK', cachesJson(page1Ids), '', nextLinkHdr(2)),
      'get-2.resp': httpResp('200 OK', cachesJson([1000, 2001]), '', 'Link: <https://api.github.com/repos/owner/repo/actions/caches?page=1>; rel="prev"\r\n'),
    });
    assert.equal(rPaged.status, 0, `双页分页应全部删除：${rPaged.stdout} ${rPaged.stderr}`);
    assert.equal(rPaged.calls.length, 103, '2 次 GET + 101 次去重 DELETE');
    assert.match(rPaged.stdout, /deleted=101, skipped_404=0/);

    // 整百末页无 rel="next"（含无 Link、仅 prev/first、假 rel="next-page" / title 内含 rel=next、100 Continue 预响应头夹带 Link）：绝不多发第 2 次 GET
    for (const [tag, prefix, hdrs] of [
      ['exact-100-no-link', '', ''],
      ['exact-100-prev-only', '', 'Link: <https://api.github.com/repos/owner/repo/actions/caches?page=1>; rel="prev", <https://api.github.com/repos/owner/repo/actions/caches?page=1>; rel="first"\r\n'],
      ['exact-100-tricky-link', '', 'Link: <https://api.github.com/x?rel=next>; title="a, b; rel=next"; rel="next-page"\r\n'],
      ['exact-100-interim-link', 'HTTP/1.1 100 Continue\r\nLink: <https://api.github.com/x?page=2>; rel="next"\r\n\r\n', ''],
    ]) {
      const rStop = runCase(tag, { 'get-1.resp': httpResp('200 OK', cachesJson(page1Ids), prefix, hdrs) });
      assert.equal(rStop.status, 0, `${tag} 整百末页应正常收尾：${rStop.stdout} ${rStop.stderr}`);
      assert.equal(rStop.calls.filter(c => c.includes(' -X GET ')).length, 1, `${tag} 无 rel="next" 时不得多发第 2 次 GET`);
      assert.equal(rStop.calls.length, 101, `${tag} 应为 1 次 GET + 100 次 DELETE`);
    }

    // 小写 link 与不带引号 / 多值 rel="foo next" 也能正常翻页（即使不足 100 条）
    const rShortNext = runCase('short-rel-next', {
      'get-1.resp': httpResp('200 OK', cachesJson([301]), '', 'link: <https://api.github.com/x?page=2>; rel="foo next"\r\n'),
      'get-2.resp': httpResp('200 OK', cachesJson([302]), '', 'link: <https://api.github.com/x?page=3>; rel=NEXT\r\n'),
      'get-3.resp': httpResp('200 OK', cachesJson([303])),
    });
    assert.equal(rShortNext.status, 0, `小写/多值 Link rel=next 应完整翻页：${rShortNext.stdout} ${rShortNext.stderr}`);
    assert.equal(rShortNext.calls.filter(c => c.includes(' -X GET ')).length, 3);
    assert.match(rShortNext.stdout, /deleted=3, skipped_404=0/);

    // 3) 删除遇到精确 HTTP 404 与首页 GET 精确 HTTP 404 → 优雅跳过
    const rDel404 = runCase('del-404', {
      'get-1.resp': httpResp('200 OK', cachesJson([101, 102, 103])),
      'del-102.resp': httpResp('404 Not Found', '{"message":"Not Found"}'),
      'del-102.resp.err': 'gh: Not Found (HTTP 404)\n',
      'del-102.resp.rc': '1',
    });
    assert.equal(rDel404.status, 0, `DELETE 404 不得误红：${rDel404.stdout} ${rDel404.stderr}`);
    assert.match(rDel404.stdout, /deleted=2, skipped_404=1/);

    const rList404 = runCase('list-404', {
      'get-1.resp': httpResp('404 Not Found', '{"message":"Not Found"}'),
      'get-1.resp.err': 'gh: Not Found (HTTP 404)\n',
      'get-1.resp.rc': '1',
    });
    assert.equal(rList404.status, 0, `首页 GET 404 不得误红：${rList404.stdout} ${rList404.stderr}`);
    assert.equal(rList404.calls.length, 1);

    // 4) 负向 fail-closed：非 404 响应体/stderr 含 "HTTP 404"、缺/错 actions_caches、分页第 2 页 404、非法 ID、无状态头均必拒且零 DELETE（单条 DELETE 403 除外）
    for (const [tag, fixtures, wantCalls] of [
      ['get-503-body-404', { 'get-1.resp': httpResp('503 Service Unavailable', '{"message":"upstream returned HTTP 404"}'), 'get-1.resp.err': 'gh: upstream returned HTTP 404 (HTTP 503)\n', 'get-1.resp.rc': '1' }, 1],
      ['del-403-body-404', { 'get-1.resp': httpResp('200 OK', cachesJson([101])), 'del-101.resp': httpResp('403 Forbidden', '{"message":"HTTP 404"}'), 'del-101.resp.err': 'gh: HTTP 404 (HTTP 403)\n', 'del-101.resp.rc': '1' }, 2],
      ['missing-array', { 'get-1.resp': httpResp('200 OK', '{"total_count":3}') }, 1],
      ['non-array', { 'get-1.resp': httpResp('200 OK', '{"actions_caches":"bad"}') }, 1],
      ['paged-p2-404', { 'get-1.resp': httpResp('200 OK', cachesJson(page1Ids), '', nextLinkHdr(2)), 'get-2.resp': httpResp('404 Not Found', '{"message":"Not Found"}'), 'get-2.resp.err': 'gh: Not Found (HTTP 404)\n', 'get-2.resp.rc': '1' }, 2],
      // RFC 9110 状态帧边界：无 Location 终态 307 响应正文首行含 HTTP/2.0 404，以及 state=1 头块夹带 HTTP/2.0 404，均必须 fail-closed 退出 1（绝不误判为 404 跳过）
      ['get-307-body-http404', { 'get-1.resp': 'HTTP/2.0 307 Temporary Redirect\r\nContent-Type: text/plain\r\n\r\nHTTP/2.0 404 Not Found\r\n\r\n', 'get-1.resp.err': 'gh: Temporary Redirect (HTTP 307)\n', 'get-1.resp.rc': '1' }, 1],
      ['del-307-body-http404', { 'get-1.resp': httpResp('200 OK', cachesJson([101])), 'del-101.resp': 'HTTP/2.0 307 Temporary Redirect\r\nContent-Type: text/plain\r\n\r\nHTTP/2.0 404 Not Found\r\n\r\n', 'del-101.resp.err': 'gh: Temporary Redirect (HTTP 307)\n', 'del-101.resp.rc': '1' }, 2],
      ['get-500-hdr-http404', { 'get-1.resp': 'HTTP/2.0 500 Internal Server Error\r\nHTTP/2.0 404 Not Found\r\n\r\n{}', 'get-1.resp.err': 'gh: Internal Server Error (HTTP 500)\n', 'get-1.resp.rc': '1' }, 1],
      ['bad-id', { 'get-1.resp': httpResp('200 OK', '{"actions_caches":[{"id":"not-a-number"}]}') }, 1],
      ['bad-id-float', { 'get-1.resp': httpResp('200 OK', '{"actions_caches":[{"id":1.5}]}') }, 1],
      ['bad-id-neg', { 'get-1.resp': httpResp('200 OK', '{"actions_caches":[{"id":-1}]}') }, 1],
      ['bad-id-bool', { 'get-1.resp': httpResp('200 OK', '{"actions_caches":[{"id":true}]}') }, 1],
      ['bad-item-null', { 'get-1.resp': httpResp('200 OK', '{"actions_caches":[null]}') }, 1],
      ['bad-json', { 'get-1.resp': httpResp('200 OK', '{broken') }, 1],
      ['no-http-header', { 'get-1.resp': 'network error HTTP 404\n', 'get-1.resp.err': 'HTTP 404\n', 'get-1.resp.rc': '1' }, 1],
      ['paged-same-page', { 'get-1.resp': httpResp('200 OK', cachesJson([401]), '', nextLinkHdr(1)) }, 1],
      ['paged-backward-page', { 'get-1.resp': httpResp('200 OK', cachesJson([401]), '', nextLinkHdr(2)), 'get-2.resp': httpResp('200 OK', cachesJson([402]), '', nextLinkHdr(1)) }, 2],
      ['paged-dup-url', { 'get-1.resp': httpResp('200 OK', cachesJson([401]), '', 'Link: <https://api.github.com/x?cursor=a>; rel="next"\r\n'), 'get-2.resp': httpResp('200 OK', cachesJson([402]), '', 'Link: <https://api.github.com/x?cursor=a>; rel="next"\r\n') }, 2],
      ['paged-empty-next', { 'get-1.resp': httpResp('200 OK', cachesJson([401]), '', 'Link: <>; rel="next"\r\n') }, 1],
    ]) {
      const rNeg = runCase(tag, fixtures);
      assert.equal(rNeg.status, 1, `${tag} 必须 fail-closed 退出 1：${rNeg.stdout} ${rNeg.stderr}`);
      assert.equal(rNeg.calls.length, wantCalls, `${tag} 调用次数不符（不得误发额外 DELETE）`);
      assert.match(rNeg.stderr, /::error::/, `${tag} 必须输出 ::error::`);
    }

    // 4b) 分页最大页数硬上限边界：恰达上限无 next 放行，超限仍带 next 则 fail-closed 退出 1 且零 DELETE
    const rMaxOk = runCase('paged-max-exact', {
      'get-1.resp': httpResp('200 OK', cachesJson([601]), '', nextLinkHdr(2)),
      'get-2.resp': httpResp('200 OK', cachesJson([602])),
    }, { CACHE_CLEANUP_MAX_PAGES: '2' });
    assert.equal(rMaxOk.status, 0, `恰达 max_pages 无后续页应放行：${rMaxOk.stdout} ${rMaxOk.stderr}`);
    assert.match(rMaxOk.stdout, /deleted=2, skipped_404=0/);
    const rMaxOver = runCase('paged-max-exceeded', {
      'get-1.resp': httpResp('200 OK', cachesJson([601]), '', nextLinkHdr(2)),
      'get-2.resp': httpResp('200 OK', cachesJson([602]), '', nextLinkHdr(3)),
    }, { CACHE_CLEANUP_MAX_PAGES: '2' });
    assert.equal(rMaxOver.status, 1, `超过 max_pages 仍带 next 必须 fail-closed 退出 1：${rMaxOver.stdout} ${rMaxOver.stderr}`);
    assert.equal(rMaxOver.calls.length, 2, '超限 fail-closed 不得发起第 3 页 GET 或任何 DELETE');
    assert.match(rMaxOver.stderr, /::error::/);

    // 5) 负向 fail-closed：非法 PR 编号、非法仓库名（含 . / .. 路径段）、非法 max_pages 必拒且零 gh 调用
    for (const [tag, extra] of [
      ['empty-pr', { PR_NUMBER: '' }],
      ['zero-pr', { PR_NUMBER: '0' }],
      ['bad-pr', { PR_NUMBER: '42/../main' }],
      ['bad-repo', { REPO_FULL_NAME: 'invalid' }],
      ['dotdot-owner', { REPO_FULL_NAME: '../evil' }],
      ['dotdot-repo', { REPO_FULL_NAME: 'owner/..' }],
      ['dot-owner', { REPO_FULL_NAME: './repo' }],
      ['dot-repo', { REPO_FULL_NAME: 'owner/.' }],
      ['bad-max-pages', { CACHE_CLEANUP_MAX_PAGES: '0' }],
    ]) {
      const rBad = runCase(tag, {}, extra);
      assert.equal(rBad.status, 1, `${tag} 必须 fail-closed 退出 1`);
      assert.equal(rBad.calls.length, 0, `${tag} 不得发起任何 gh api 调用`);
      assert.match(rBad.stderr, /::error::/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ci.yml：fetch-depth 精确白名单——filter / check / render (golden) / windows-paths (core) 与各矩阵 tests-rest 严格为 0，其余非历史依赖分片为 1', () => {
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });
  const checkoutOf = jobName => {
    const step = parsed.jobs[jobName].steps.find(s => String(s.uses).startsWith('actions/checkout@'));
    assert.ok(step, `${jobName} 缺少 actions/checkout 步骤`);
    return step;
  };
  const evalMatrixPartExpr = (template, part) => {
    const m = /^\$\{\{\s*([\s\S]+?)\s*\}\}$/.exec(String(template ?? ''));
    assert.ok(m, `应为 \${{ ... }} 表达式，实际为 ${JSON.stringify(template)}`);
    assert.doesNotMatch(m[1], /\?[^?]*:/, `GitHub Actions 表达式不支持三元运算符 ?:：${JSON.stringify(template)}`);
    const eq = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
    const js = m[1]
      .replace(/([^\s]+)\s*!=\s*('[^']*')/g, '!eq($1, $2)')
      .replace(/([^\s]+)\s*==\s*('[^']*')/g, 'eq($1, $2)');
    return new Function('matrix', 'eq', `return (${js});`)({ part }, eq);
  };
  // 负向自检：在 GHA / JS 短路语义里 0 为 falsy，误写 `== '...' && 0 || 1` 会落回 1
  for (const p of ['core', 'smoke', 'tests-rest']) {
    assert.equal(evalMatrixPartExpr(`\${{ matrix.part == '${p}' && 0 || 1 }}`, p), 1);
  }

  for (const jobName of ['filter', 'check']) {
    assert.strictEqual(checkoutOf(jobName).with?.['fetch-depth'], 0, `${jobName} 依赖完整历史，fetch-depth 必须严格为 0`);
  }
  for (const jobName of ['rust', 'unit-node24', 'env-smoke-matrix']) {
    assert.strictEqual(checkoutOf(jobName).with?.['fetch-depth'], 1, `${jobName} 零 git 历史依赖，fetch-depth 应为 1`);
  }
  const matrixSpecs = [
    ['unit-matrix', FULL.unit, new Set(['tests-rest-b']), 7],
    ['render', FULL.render, new Set(['golden', 'tests-rest-b']), 10],
    ['windows-paths-matrix', FULL.windows, new Set(['core', 'tests-other']), 13],
  ];
  for (const [jobName, legs, fullParts, shallowCount] of matrixSpecs) {
    const depthExpr = checkoutOf(jobName).with?.['fetch-depth'];
    for (const p of fullParts) {
      assert.strictEqual(evalMatrixPartExpr(depthExpr, p), 0, `${jobName} (${p}) 需完整历史，fetch-depth 必须求值为 0`);
    }
    const shallowLegs = legs.filter(l => !fullParts.has(l.part));
    assert.equal(shallowLegs.length, shallowCount, `${jobName} 浅克隆分片数量不符`);
    for (const leg of shallowLegs) {
      assert.strictEqual(evalMatrixPartExpr(depthExpr, leg.part), 1, `${jobName} (${leg.part}) 零历史依赖，fetch-depth 应求值为 1`);
    }
  }
});

test('ci.yml：rust job 是内核的强阻断——default 与 script-runtime 两档并行矩阵 + cargo-nextest 零重试（sha256 锁定），编译告警当错误，无 continue-on-error，rust-gate 汇总两档托底', () => {
  const text = read('.github/workflows/ci.yml'), jobs = jobsOf(text);
  const parsed = parseYaml(text, { strict: true, uniqueKeys: true });
  const rust = jobs.rust;
  assert.ok(rust, 'ci.yml 缺少 rust job');
  assert.equal(parsed.jobs.rust.name, 'rust (core-render, ${{ matrix.part }})');
  assert.deepEqual(parsed.jobs.rust.strategy?.matrix?.include, [
    { part: 'default', features_args: '' },
    { part: 'script-runtime', features_args: '--features script-runtime' },
  ], 'rust 必须并行覆盖 default 与 --features script-runtime 两档，缺哪档都拦');
  assert.equal(parsed.jobs.rust.strategy?.['fail-fast'], false, 'rust 矩阵不得 fail-fast 吞掉另一档报错');
  assert.match(rust, /needs: filter\b/, 'rust 要依赖 filter');
  assert.match(rust, /if: needs\.filter\.outputs\.run_rust == 'true' && needs\.filter\.outputs\.is_draft != 'true'/, 'rust 要按 filter.outputs.run_rust 与非 Draft 门控，零触及内核/工具链/工作流或 Draft PR 不白跑冷编译');
  assert.match(rust, /timeout-minutes:\s*\d+/, 'rust 没有 timeout-minutes');
  assert.doesNotMatch(rust.replace(/^\s*#.*$/gm, ''), /continue-on-error/, 'rust 不许用 continue-on-error 吞红');
  assert.equal(parsed.jobs.rust.env?.RUSTFLAGS, '-D warnings', 'RUSTFLAGS 必须是 -D warnings：编译告警当错误');
  assert.equal(parsed.jobs.rust.defaults?.run?.['working-directory'], 'beiming/sources/core/path', 'rust 的命令要在内核目录里跑');
  assert.equal(parsed.jobs.rust.steps.find(s => String(s.uses).startsWith('actions/checkout@')).with?.['fetch-depth'], 1, 'rust 零 git 历史依赖，fetch-depth 应为 1');
  const parseChannel = parsed.jobs.rust.steps.find(s => s.id === 'rust_tc');
  assert.ok(parseChannel?.run, 'rust_tc 必须解析工具链 channel');
  // cargo-nextest 锁定正式版与 sha256（Fail-Closed）+ 缓存
  assert.match(String(parsed.env?.NEXTEST_URL ?? ''), /^https:\/\/github\.com\/nextest-rs\/nextest\/releases\/download\/cargo-nextest-[\d.]+\/cargo-nextest-[\d.]+-x86_64-unknown-linux-gnu\.tar\.gz$/);
  assert.match(String(parsed.env?.NEXTEST_SHA256 ?? ''), /^[0-9a-f]{64}$/);
  const nextestInstall = parsed.jobs.rust.steps.find(s => typeof s.run === 'string' && s.run.includes('NEXTEST_SHA256'));
  assert.ok(nextestInstall, 'rust 必须包含 sha256 校验的 cargo-nextest 安装步骤');
  assert.match(nextestInstall.run, /sha256sum -c -/, 'cargo-nextest 下载必须校验 sha256');
  const nextestCache = parsed.jobs.rust.steps.find(s => String(s.uses).startsWith('actions/cache@') && s.with?.path === '~/.cache/beiming-nextest');
  assert.ok(nextestCache, 'rust 须缓存 cargo-nextest');
  assert.equal(nextestCache.with?.key, 'cargo-nextest-linux-x64-${{ env.NEXTEST_SHA256 }}');
  const checkStep = parsed.jobs.rust.steps.find(s => typeof s.run === 'string' && s.run.includes('cargo check --all-targets'));
  const nextestStep = parsed.jobs.rust.steps.find(s => typeof s.run === 'string' && s.run.includes('cargo nextest run --lib'));
  assert.ok(checkStep && nextestStep, 'rust 必须同时跑 cargo check --all-targets 与 cargo nextest run --lib');
  assert.equal(checkStep.env?.FEATURES_ARGS, '${{ matrix.features_args }}');
  assert.equal(nextestStep.env?.FEATURES_ARGS, '${{ matrix.features_args }}');
  assert.match(nextestStep.run, /--no-fail-fast --retries 0/, 'cargo-nextest 严禁启用重试且必须 --no-fail-fast');
  assert.doesNotMatch(parsed.jobs.rust.steps.filter(s => typeof s.run === 'string').map(s => s.run).join('\n'), /clippy/, 'rust 的任何一步都不得擅自换成 clippy：那是基线没有的更严新门，等于替内核凭空加阻断');
  // Swatinem/rust-cache 固定到提交哈希（行尾版本注释由供应链守卫统一核对），workspaces 指向内核目录且按 matrix.part 分键
  const rustCache = parsed.jobs.rust.steps.find(s => String(s.uses).startsWith('Swatinem/rust-cache@'));
  assert.ok(rustCache, 'rust 须用 Swatinem/rust-cache 复用编译产物');
  assert.match(String(rustCache.uses), /^Swatinem\/rust-cache@[0-9a-f]{40}$/, 'rust-cache 必须固定到 40 位提交哈希');
  assert.equal(rustCache.with?.workspaces, 'beiming/sources/core/path', 'rust-cache 的 workspaces 要指向内核目录');
  assert.equal(rustCache.with?.key, '${{ matrix.part }}', 'rust-cache 须按 matrix.part 分键隔离 default 与 script-runtime 缓存');
  // rustup 工具链缓存按 rust-toolchain.toml 键控：换工具链版本自动失效
  const toolchainCache = parsed.jobs.rust.steps.find(s => String(s.uses).startsWith('actions/cache@') && String(s.with?.key).startsWith('rustup-v2-'));
  assert.ok(toolchainCache, 'rust 须缓存 rustup 工具链');
  assert.equal(toolchainCache.with?.key, "rustup-v2-${{ runner.os }}-${{ steps.rust_tc.outputs.channel }}-${{ hashFiles('beiming/sources/core/path/rust-toolchain.toml') }}");
  assert.deepEqual(toolchainCache.with.path.trim().split('\n'), ['~/.rustup/toolchains/${{ steps.rust_tc.outputs.channel }}-*', '~/.rustup/update-hashes']);
  // 负向自检：门控写反了要拦住
  assert.doesNotMatch(rust, /run_rust == 'false'/);
  // rust-gate 汇总托底：run_rust=false 且 rust 跳过才放行，其余一律核对 rust 两档结果
  const gate = jobs['rust-gate'];
  assert.match(gate, /^ {4}name: rust-gate$/m);
  assert.match(gate, /needs: \[filter, rust\]/);
  assert.match(gate, /if: always\(\)/);
  assert.match(gate, /test "\$FILTER_RESULT" = success/);
  assert.match(gate, /test "\$RUST_RESULT" = success/);
  assert.match(gate, /if \[ "\$RUN_RUST" = false \] && \[ "\$RUST_RESULT" = skipped \]/);
  assert.match(gate, /node tests\/ci\/gate-legs\.mjs/);
});

test('rust_tc 从 toolchain 表读取缩进与引号，空 channel 拒绝输出缓存键', t => {
  if (process.platform === 'win32') return;
  const step = parseYaml(read('.github/workflows/ci.yml')).jobs.rust.steps.find(s => s.id === 'rust_tc');
  const { root, cleanup } = makeRepo({});
  t.after(cleanup);
  for (const [value, expected] of [["'1.100.0'", '1.100.0'], ['"stable"', 'stable'], ['"  "', ''], [null, '']]) {
    fs.writeFileSync(path.join(root, 'rust-toolchain.toml'), `[other]\nchannel = "ignored"\n[toolchain]\n${value ? `  channel = ${value}` : ''}\n`);
    const output = path.join(root, 'output');
    fs.writeFileSync(output, '');
    const r = spawnSync('bash', ['-e', '-c', step.run], { cwd: root, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8' });
    assert.equal(r.status, expected ? 0 : 1, r.stderr);
    assert.equal(fs.readFileSync(output, 'utf8'), expected ? `channel=${expected}\n` : '');
    if (!expected) assert.match(r.stdout, /::error::/);
  }
});

test('分片执行前检查捎带域，主片缺能力时报告所有套件', async t => {
  const { root, cleanup } = makeRepo({
    'beiming/cards/a.test.mjs': 'throw Error("不应启动主片");',
    'tests/qa/q.test.mjs': 'throw Error("不应启动捎带域");',
  });
  t.after(cleanup);
  const report = path.join(root, 'report.json');
  const run = () => runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--domain', 'beiming', '--part', 'a', '--extra-only', 'qa', '--root', root, '--report', report], { env: { BEIMING_TEST_GPU: '' } });
  const readReport = () => JSON.parse(fs.readFileSync(report, 'utf8'));
  for (const [config, code] of [[{ timeoutSec: -1 }, 1], [{ requires: ['gpu'] }, 3]]) {
    fs.writeFileSync(path.join(root, 'tests/qa/suite.json'), JSON.stringify(config));
    const result = await run();
    assert.equal(result.code, code, result.stderr);
    assert.doesNotMatch(result.stderr, /▶/);
    assert.equal(readReport().summary.suites, 2);
  }
  fs.writeFileSync(path.join(root, 'tests/qa/suite.json'), '{}');
  fs.mkdirSync(path.join(root, 'tests/beiming'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests/beiming/suite.json'), '{"requires":["gpu"]}');
  const result = await run();
  assert.equal(result.code, 0, result.stderr);
  const { suites, summary } = readReport();
  assert.deepEqual(suites.map(s => [s.id, s.status]), [['beiming:node[a]', 'skip'], ['qa:node', 'skip']]);
  assert.deepEqual([summary.suites, summary.ran, summary.skippedSuites], [2, 0, 2]);
});

test('ci.yml：render、env-smoke-matrix 与 windows-paths-matrix 的 Linux/Windows 复用按 sha256 键控的 FFmpeg+ffprobe 缓存，命中跳过下载、缺 ffprobe 清目录重下', () => {
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });
  const renderSteps = parsed.jobs.render.steps;
  const renderFfmpegCache = renderSteps.find(s => s.name === '缓存 FFmpeg');
  const renderInstall = renderSteps.find(s => s.name === '安装 FFmpeg（静态构建，校验 sha256）');
  const envSteps = parsed.jobs['env-smoke-matrix'].steps;

  const linuxCache = envSteps.find(s => s.name === '缓存 FFmpeg（Linux）');
  const linuxInstall = envSteps.find(s => s.name === '安装 FFmpeg（Linux）');
  assert.ok(renderInstall && linuxCache && linuxInstall, 'render 或 env-smoke-matrix 缺少 Linux FFmpeg 缓存或安装步骤');
  assert.equal(renderInstall.env?.RUNNER_ENVIRONMENT, '${{ runner.environment }}', 'render 安装 FFmpeg 须经 env 传入 RUNNER_ENVIRONMENT');
  assert.match(renderInstall.run, /CI_PREBAKED_FFMPEG_DIR:-\/opt\/ci-cache\/beiming-ffmpeg/, 'render 自托管须优先检测预装 /opt/ci-cache/beiming-ffmpeg');
  assert.match(renderInstall.run, /\[ "\$\{RUNNER_ENVIRONMENT:-\}" = "self-hosted" \] && \[ -f "\$prebaked\/\.sha256" \] && \[ "\$\(tr -d '\[:space:\]' < "\$prebaked\/\.sha256"\)" = "\$FFMPEG_SHA256" \] && \[ -f "\$prebaked\/bin\/ffmpeg" \] && \[ -x "\$prebaked\/bin\/ffmpeg" \] && \[ -f "\$prebaked\/bin\/ffprobe" \] && \[ -x "\$prebaked\/bin\/ffprobe" \]/, 'render 自托管仅在预装 .sha256 精确匹配且 ffmpeg/ffprobe 均为可执行文件时复用');
  assert.match(renderInstall.run, /sha256sum -c -/, 'render 预装缺失或托管缓存未命中时须回退校验 sha256');
  const renderFontsStep = renderSteps.find(s => s.name === '取锁定的 OFL 字体（= beiming fonts fetch）');
  assert.ok(renderFontsStep, 'render 缺少字体获取步骤');
  assert.equal(renderFontsStep.env?.RUNNER_ENVIRONMENT, '${{ runner.environment }}', 'render 字体步骤须经 env 传入 RUNNER_ENVIRONMENT');
  assert.match(renderFontsStep.run, /CI_PREBAKED_FONTS_DIR:-\/opt\/ci-cache\/fonts/, 'render 自托管须优先检测预装 /opt/ci-cache/fonts');
  assert.match(renderFontsStep.run, /node tools\/fonts\/fetch\.mjs --cache "\$prebaked_fonts" --check/, 'render 自托管须用 fetch.mjs --cache --check 逐字节核对 sha256');
  assert.match(renderFontsStep.run, /echo "BEIMING_FONT_CACHE=\$prebaked_fonts" >> "\$GITHUB_ENV"/, '核对通过须写 BEIMING_FONT_CACHE 进 GITHUB_ENV');
  assert.equal(linuxCache.if, "runner.os == 'Linux'");
  assert.equal(linuxCache.with?.path, renderFfmpegCache.with?.path, 'Linux FFmpeg 缓存路径须与 render 一致');
  assert.equal(linuxCache.with?.key, renderFfmpegCache.with?.key, 'Linux FFmpeg 缓存键须与 render 一致');
  assert.equal(linuxCache.with?.key, 'ffmpeg-linux64-${{ env.FFMPEG_SHA256 }}');
  assert.match(linuxInstall.run, /sha256sum -c -/, 'Linux FFmpeg 缓存未命中时须校验 sha256');
  assert.match(linuxInstall.run, /if \[ ! -x "\$dir\/bin\/ffmpeg" \] \|\| \[ ! -x "\$dir\/bin\/ffprobe" \]; then/, '须同时校验 ffmpeg 与 ffprobe');
  assert.match(linuxInstall.run, /rm -rf "\$dir"\n\s*mkdir -p "\$dir"/, '重下解压前须先 rm -rf 清除半损目录');

  const winCache = envSteps.find(s => s.name === '缓存 FFmpeg（Windows）');
  const winInstall = envSteps.find(s => s.name === '安装 FFmpeg（Windows）');
  assert.ok(winCache && winInstall, 'env-smoke-matrix 缺少 Windows FFmpeg 缓存或安装步骤');
  assert.equal(winCache.if, "runner.os == 'Windows'");
  assert.equal(winCache.with?.path, '~/AppData/Local/beiming-ffmpeg');
  assert.equal(winCache.with?.key, 'ffmpeg-win64-${{ env.FFMPEG_WIN_SHA256 }}');
  assert.match(winInstall.run, /Get-FileHash\s+\$zip\s+-Algorithm\s+SHA256/, 'Windows FFmpeg 缓存未命中时须校验 sha256');
  assert.match(winInstall.run, /ffprobe\.exe/, 'Windows FFmpeg 须同时核对 ffmpeg.exe 与 ffprobe.exe');
  assert.match(winInstall.run, /-hide_banner -version/, 'Windows FFmpeg 缓存命中后仍须核对可执行文件');

  // windows-paths-matrix 的 audio-py 分片复用同一份 ffmpeg-win64 缓存（同键、同路径、同一 actions/cache 提交哈希）：命中跳过下载、缺 ffprobe 清目录重下
  const winPathsSteps = parsed.jobs['windows-paths-matrix'].steps;
  const wpCache = winPathsSteps.find(s => s.name === '缓存 FFmpeg（Windows）');
  const wpInstall = winPathsSteps.find(s => s.name === '为真实音频回归安装锁定的 FFmpeg');
  assert.ok(wpCache && wpInstall, 'windows-paths-matrix 缺少 Windows FFmpeg 缓存或安装步骤');
  assert.equal(wpCache.if, "runner.environment != 'self-hosted' && (matrix.shard_domain == 'audio')", 'FFmpeg 缓存仅给 audio-py 分片且跳过自托管云端读写');
  assert.equal(wpCache.with?.path, winCache.with?.path, 'windows-paths-matrix FFmpeg 缓存路径须与 env-smoke 一致');
  assert.equal(wpCache.with?.key, winCache.with?.key, 'windows-paths-matrix FFmpeg 缓存键须与 env-smoke 一致');
  assert.equal(String(wpCache.uses), String(winCache.uses), 'windows-paths-matrix 与 env-smoke 用同一个 actions/cache 提交哈希');
  assert.match(wpInstall.run, /AppData\\Local\\beiming-ffmpeg/, 'windows-paths-matrix 安装目录须落在缓存路径上');
  assert.match(wpInstall.run, /Reusing cached FFmpeg/, '缓存命中（ffmpeg+ffprobe 齐全）须零下载复用');
  assert.match(wpInstall.run, /Get-FileHash\s+\$zip\s+-Algorithm\s+SHA256/, '缓存未命中时须校验 sha256');
  const hosted = wpInstall.run.slice(wpInstall.run.indexOf('$cacheDir = Join-Path $HOME'));
  assert.doesNotMatch(hosted, /\$env:RUNNER_TEMP/i, '托管分支不能跨卷移动临时目录');
  assert.match(hosted, /\$cacheParent = Split-Path -Parent \$cacheDir\s+New-Item [^\n]*-Path \$cacheParent[^\n]*\s+\$tmpDir = Join-Path \$cacheParent [^\n]*\[guid\]::NewGuid\(\)/);
  assert.match(hosted, /try \{[^]*?curl\.exe[^]*?Get-FileHash[^]*?Expand-Archive[^]*?Remove-Item -LiteralPath \$zip[^]*?Test-Path -LiteralPath \$tmpProbe[^]*?Move-Item -LiteralPath \$tmpDir -Destination \$cacheDir[^]*?\} finally \{\s*if \(Test-Path -LiteralPath \$tmpDir\) \{ Remove-Item -LiteralPath \$tmpDir -Recurse -Force -ErrorAction SilentlyContinue/);
  assert.match(wpInstall.run, /Remove-Item -LiteralPath \$cacheDir -Recurse -Force/, '半损缓存重下前须清目录');
  assert.match(wpInstall.run, /ffprobe\.exe/, '须同时核对 ffmpeg.exe 与 ffprobe.exe');

  if (process.platform !== 'win32') {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-env-ffmpeg-'));
    try {
      const fakeHome = path.join(tmp, 'home');
      const binDir = path.join(fakeHome, '.cache', 'beiming-ffmpeg', 'bin');
      const mockTools = path.join(tmp, 'mock-tools');
      const ghPath = path.join(tmp, 'github_path.txt');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(mockTools, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'ffmpeg'), '#!/bin/sh\necho "ffmpeg version 8.1-cached"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(binDir, 'ffprobe'), '#!/bin/sh\necho "ffprobe version 8.1-cached"\n', { mode: 0o755 });
      // 阻断 curl：证明缓存命中时绝不重复下载
      fs.writeFileSync(path.join(mockTools, 'curl'), '#!/bin/sh\necho "curl must not be called on cache hit" >&2\nexit 99\n', { mode: 0o755 });
      const rHit = spawnSync('bash', ['-c', linuxInstall.run], {
        cwd: tmp,
        env: {
          PATH: `${mockTools}:${process.env.PATH || ''}`,
          HOME: fakeHome,
          RUNNER_TEMP: tmp,
          GITHUB_PATH: ghPath,
          FFMPEG_URL: 'https://invalid.example/ffmpeg.tar.xz',
          FFMPEG_SHA256: '0'.repeat(64),
        },
        encoding: 'utf8',
      });
      assert.equal(rHit.status, 0, `Linux FFmpeg 缓存命中应零下载并通过校验：${rHit.stdout} ${rHit.stderr}`);
      assert.match(rHit.stdout, /ffmpeg version 8\.1-cached/);
      assert.equal(fs.readFileSync(ghPath, 'utf8').trim(), binDir);

      // 半损缓存（缺 ffprobe + 残留脏文件）必须触发重下并在解压前 rm -rf 清理目录
      fs.rmSync(path.join(binDir, 'ffprobe'));
      const staleFile = path.join(fakeHome, '.cache', 'beiming-ffmpeg', 'stale.tmp');
      fs.writeFileSync(staleFile, 'stale');
      fs.writeFileSync(path.join(mockTools, 'curl'), '#!/bin/sh\nout=""; while [ "$#" -gt 0 ]; do [ "$1" = "-o" ] && out="$2" && shift; shift; done; printf "mock-tar" > "$out"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(mockTools, 'sha256sum'), '#!/bin/sh\ncat >/dev/null\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(mockTools, 'tar'), '#!/bin/sh\ndst=""; while [ "$#" -gt 0 ]; do [ "$1" = "-C" ] && dst="$2" && shift; shift; done; mkdir -p "$dst/bin"; printf "#!/bin/sh\\necho ffmpeg version 8.1-fresh\\n" > "$dst/bin/ffmpeg"; printf "#!/bin/sh\\necho ffprobe\\n" > "$dst/bin/ffprobe"; chmod +x "$dst/bin/ffmpeg" "$dst/bin/ffprobe"\n', { mode: 0o755 });
      const rPartial = spawnSync('bash', ['-c', renderInstall.run], {
        cwd: tmp,
        env: { PATH: `${mockTools}:${process.env.PATH || ''}`, HOME: fakeHome, RUNNER_TEMP: tmp, GITHUB_PATH: ghPath, RUNNER_ENVIRONMENT: 'github-hosted', FFMPEG_URL: 'https://invalid.example/ffmpeg.tar.xz', FFMPEG_SHA256: '0'.repeat(64) },
        encoding: 'utf8',
      });
      assert.equal(rPartial.status, 0, `缺 ffprobe 半损缓存应自动清理重下：${rPartial.stdout} ${rPartial.stderr}`);
      assert.match(rPartial.stdout, /ffmpeg version 8\.1-fresh/);
      assert.equal(fs.existsSync(staleFile), false, '重下解压前必须 rm -rf 清除半损目录里的残留文件');

      // 自托管优先复用预烤 /opt/ci-cache/beiming-ffmpeg（须 .sha256 精确匹配才零下载复用），缺/错 .sha256 或缺 ffprobe 均回退下载+SHA256 校验，托管环境不走预烤分支
      const prebakedDir = path.join(tmp, 'prebaked-ffmpeg');
      const prebakedBin = path.join(prebakedDir, 'bin');
      const selfHome = path.join(tmp, 'self-home');
      const selfGhPath = path.join(tmp, 'self_github_path.txt');
      fs.mkdirSync(prebakedBin, { recursive: true });
      fs.mkdirSync(selfHome, { recursive: true });
      fs.writeFileSync(path.join(prebakedDir, '.sha256'), `${'0'.repeat(64)}\n`);
      fs.writeFileSync(path.join(prebakedBin, 'ffmpeg'), '#!/bin/sh\necho "ffmpeg version 8.1-prebaked"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(prebakedBin, 'ffprobe'), '#!/bin/sh\necho "ffprobe version 8.1-prebaked"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(mockTools, 'curl'), '#!/bin/sh\necho "curl must not be called on prebaked hit" >&2\nexit 99\n', { mode: 0o755 });
      const rPrebaked = spawnSync('bash', ['-c', renderInstall.run], {
        cwd: tmp,
        env: {
          PATH: `${mockTools}:${process.env.PATH || ''}`,
          HOME: selfHome,
          RUNNER_TEMP: tmp,
          GITHUB_PATH: selfGhPath,
          RUNNER_ENVIRONMENT: 'self-hosted',
          CI_PREBAKED_FFMPEG_DIR: prebakedDir,
          FFMPEG_URL: 'https://invalid.example/ffmpeg.tar.xz',
          FFMPEG_SHA256: '0'.repeat(64),
        },
        encoding: 'utf8',
      });
      assert.equal(rPrebaked.status, 0, `自托管命中预装 FFmpeg 应零下载通过：${rPrebaked.stdout} ${rPrebaked.stderr}`);
      assert.match(rPrebaked.stdout, /ffmpeg version 8\.1-prebaked/);
      assert.equal(fs.readFileSync(selfGhPath, 'utf8').trim(), prebakedBin);
      assert.equal(fs.existsSync(path.join(selfHome, '.cache', 'beiming-ffmpeg')), false, '命中预装时零复制、不创建 ~/.cache/beiming-ffmpeg');

      // 负向实跑：预装目录缺 .sha256 或 .sha256 不匹配旧版二进制时，必须拒绝复用并回退下载+sha256sum 校验
      fs.writeFileSync(path.join(mockTools, 'curl'), '#!/bin/sh\nout=""; while [ "$#" -gt 0 ]; do [ "$1" = "-o" ] && out="$2" && shift; shift; done; printf "mock-tar" > "$out"\n', { mode: 0o755 });
      for (const [tag, marker] of [['missing-marker', null], ['wrong-marker', `${'1'.repeat(64)}\n`], ['empty-marker', '   \n']]) {
        const homeNeg = path.join(tmp, `self-home-${tag}`);
        const ghNeg = path.join(tmp, `gh_${tag}.txt`);
        fs.mkdirSync(homeNeg, { recursive: true });
        if (marker === null) fs.rmSync(path.join(prebakedDir, '.sha256'), { force: true });
        else fs.writeFileSync(path.join(prebakedDir, '.sha256'), marker);
        const rNeg = spawnSync('bash', ['-c', renderInstall.run], {
          cwd: tmp,
          env: {
            PATH: `${mockTools}:${process.env.PATH || ''}`,
            HOME: homeNeg,
            RUNNER_TEMP: tmp,
            GITHUB_PATH: ghNeg,
            RUNNER_ENVIRONMENT: 'self-hosted',
            CI_PREBAKED_FFMPEG_DIR: prebakedDir,
            FFMPEG_URL: 'https://invalid.example/ffmpeg.tar.xz',
            FFMPEG_SHA256: '0'.repeat(64),
          },
          encoding: 'utf8',
        });
        assert.equal(rNeg.status, 0, `${tag} 应拒绝旧预装并回退下载校验：${rNeg.stdout} ${rNeg.stderr}`);
        assert.match(rNeg.stdout, /ffmpeg version 8\.1-fresh/, `${tag} 绝不能复用未通过 .sha256 核验的旧二进制`);
        assert.equal(fs.readFileSync(ghNeg, 'utf8').trim(), path.join(homeNeg, '.cache', 'beiming-ffmpeg', 'bin'));
      }
      fs.writeFileSync(path.join(prebakedDir, '.sha256'), `${'0'.repeat(64)}\n`);

      // 托管环境即便存在预装目录也不走预装分支，继续使用 ~/.cache/beiming-ffmpeg
      const hostedGhPath = path.join(tmp, 'hosted_github_path.txt');
      const rHostedIgnore = spawnSync('bash', ['-c', renderInstall.run], {
        cwd: tmp,
        env: {
          PATH: `${mockTools}:${process.env.PATH || ''}`,
          HOME: fakeHome,
          RUNNER_TEMP: tmp,
          GITHUB_PATH: hostedGhPath,
          RUNNER_ENVIRONMENT: 'github-hosted',
          CI_PREBAKED_FFMPEG_DIR: prebakedDir,
          FFMPEG_URL: 'https://invalid.example/ffmpeg.tar.xz',
          FFMPEG_SHA256: '0'.repeat(64),
        },
        encoding: 'utf8',
      });
      assert.equal(rHostedIgnore.status, 0, `托管环境存在预装目录时应使用 ~/.cache/beiming-ffmpeg：${rHostedIgnore.stdout} ${rHostedIgnore.stderr}`);
      assert.match(rHostedIgnore.stdout, /ffmpeg version 8\.1-fresh/);
      assert.equal(fs.readFileSync(hostedGhPath, 'utf8').trim(), binDir);

      // 自托管预装缺 ffprobe → 无缝回退下载+校验路径
      fs.rmSync(path.join(prebakedBin, 'ffprobe'));
      const fallbackGhPath = path.join(tmp, 'fallback_github_path.txt');
      const rFallback = spawnSync('bash', ['-c', renderInstall.run], {
        cwd: tmp,
        env: {
          PATH: `${mockTools}:${process.env.PATH || ''}`,
          HOME: selfHome,
          RUNNER_TEMP: tmp,
          GITHUB_PATH: fallbackGhPath,
          RUNNER_ENVIRONMENT: 'self-hosted',
          CI_PREBAKED_FFMPEG_DIR: prebakedDir,
          FFMPEG_URL: 'https://invalid.example/ffmpeg.tar.xz',
          FFMPEG_SHA256: '0'.repeat(64),
        },
        encoding: 'utf8',
      });
      assert.equal(rFallback.status, 0, `自托管预装缺失 ffprobe 应无缝回退下载校验：${rFallback.stdout} ${rFallback.stderr}`);
      assert.match(rFallback.stdout, /ffmpeg version 8\.1-fresh/);
      assert.equal(fs.readFileSync(fallbackGhPath, 'utf8').trim(), path.join(selfHome, '.cache', 'beiming-ffmpeg', 'bin'));

      // 自托管预装字体步骤：--check 核对通过写 BEIMING_FONT_CACHE 进 GITHUB_ENV；核对失败/缺目录/托管均 Fail-Closed 回退 fetch.mjs
      const fontWs = path.join(tmp, 'font-ws');
      const prebakedFonts = path.join(tmp, 'prebaked-fonts');
      fs.mkdirSync(path.join(fontWs, 'tools/fonts'), { recursive: true });
      fs.mkdirSync(prebakedFonts, { recursive: true });
      const fontLog = path.join(tmp, 'font-fetch.log');
      fs.writeFileSync(path.join(fontWs, 'tools/fonts/fetch.mjs'), [
        "import fs from 'node:fs';",
        'const args = process.argv.slice(2);',
        `fs.appendFileSync(${JSON.stringify(fontLog)}, JSON.stringify(args) + '\\n');`,
        "if (args.includes('--check') && process.env.MOCK_FONT_CHECK_FAIL === '1') process.exit(4);",
      ].join('\n') + '\n');
      const runFonts = (tag, extraEnv) => {
        const ghEnv = path.join(tmp, `gh-env-${tag}.txt`);
        fs.writeFileSync(ghEnv, '');
        fs.writeFileSync(fontLog, '');
        const r = spawnSync('bash', ['-c', renderFontsStep.run], {
          cwd: fontWs,
          env: { PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}`, GITHUB_ENV: ghEnv, CI_PREBAKED_FONTS_DIR: prebakedFonts, ...extraEnv },
          encoding: 'utf8',
        });
        const calls = fs.readFileSync(fontLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
        return { ...r, ghEnv: fs.readFileSync(ghEnv, 'utf8'), calls };
      };
      const fHit = runFonts('hit', { RUNNER_ENVIRONMENT: 'self-hosted' });
      assert.equal(fHit.status, 0, `预装字体 --check 通过应零下载复用：${fHit.stderr}`);
      assert.equal(fHit.ghEnv.trim(), `BEIMING_FONT_CACHE=${prebakedFonts}`);
      assert.deepEqual(fHit.calls, [['--cache', prebakedFonts, '--check']]);
      const fFail = runFonts('mismatch', { RUNNER_ENVIRONMENT: 'self-hosted', MOCK_FONT_CHECK_FAIL: '1' });
      assert.equal(fFail.status, 0, `预装字体 --check 失败应回退 fetch.mjs：${fFail.stderr}`);
      assert.equal(fFail.ghEnv.trim(), '');
      assert.deepEqual(fFail.calls, [['--cache', prebakedFonts, '--check'], []]);
      const fMiss = runFonts('missing', { RUNNER_ENVIRONMENT: 'self-hosted', CI_PREBAKED_FONTS_DIR: path.join(tmp, 'no-fonts') });
      assert.equal(fMiss.status, 0);
      assert.equal(fMiss.ghEnv.trim(), '');
      assert.deepEqual(fMiss.calls, [[]]);
      const fHosted = runFonts('hosted', { RUNNER_ENVIRONMENT: 'github-hosted' });
      assert.equal(fHosted.status, 0);
      assert.equal(fHosted.ghEnv.trim(), '');
      assert.deepEqual(fHosted.calls, [[]]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('ci.yml：windows-paths-matrix 托管机在 checkout 前排除 Windows Defender、uv pip install 严格保留 --require-hashes 与 $LASTEXITCODE 检查、字体缓存位于 checkout 后与 fetch 前', () => {
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });
  const steps = parsed.jobs['windows-paths-matrix'].steps;
  const defenderIdx = steps.findIndex(s => typeof s.run === 'string' && s.run.includes('Add-MpPreference'));
  const checkoutIdx = steps.findIndex(s => String(s.uses).startsWith('actions/checkout@'));
  const pyInstallIdx = steps.findIndex(s => typeof s.run === 'string' && s.run.includes('requirements.lock'));
  const fontCacheIdx = steps.findIndex(s => String(s.uses).startsWith('actions/cache@') && s.with?.path === '.cache/fonts');
  const fontFetchIdx = steps.findIndex(s => typeof s.run === 'string' && s.run.includes('tools/fonts/fetch.mjs'));

  assert.equal(defenderIdx, 0, 'Defender 排除步骤必须是 windows-paths-matrix 的第一步');
  assert.ok(checkoutIdx > defenderIdx, 'Defender 排除步骤必须位于 actions/checkout 之前');
  const defender = steps[defenderIdx];
  assert.equal(defender.if, "runner.environment != 'self-hosted'", 'Defender 排除步骤仅在托管机执行');
  assert.match(defender.run, /Add-MpPreference\s+-ExclusionPath\s+\$env:GITHUB_WORKSPACE,\s*\$env:RUNNER_TEMP,\s*"\$env:LOCALAPPDATA\\npm-cache",\s*"\$env:LOCALAPPDATA\\pip"/, 'Defender 排除需覆盖 workspace、temp、npm-cache 与 pip 目录');
  assert.match(defender.run, /try\s*\{[\s\S]*Add-MpPreference[\s\S]*\}\s*catch\s*\{[\s\S]*Write-Output\s+"::warning::Defender exclusion skipped: \$_"/, 'Defender 排除须包裹 try/catch 容错告警');

  assert.ok(pyInstallIdx > checkoutIdx, 'Python 依赖安装必须在 checkout 之后');
  const pyInstall = steps[pyInstallIdx];
  assert.equal(pyInstall.id, 'venv', 'Windows Python 依赖安装步骤应为 id: venv');
  assert.equal(pyInstall.env?.SETUP_PY, '${{ steps.py.outputs.python-path }}', 'Windows .venv-ci 准备必须经 env 传入 SETUP_PY');
  assertWindowsVenvPrepareRun(pyInstall.run);

  assert.ok(fontCacheIdx > checkoutIdx && fontCacheIdx < fontFetchIdx, '字体缓存须位于 checkout 之后、tools/fonts/fetch.mjs 之前');

  const winFfmpegStep = steps.find(s => s.name === '为真实音频回归安装锁定的 FFmpeg');
  assert.ok(winFfmpegStep, 'windows-paths-matrix 缺少 FFmpeg 安装步骤');
  assert.equal(winFfmpegStep.if, "matrix.shard_domain == 'audio'");
  assert.equal(winFfmpegStep.env?.RUNNER_ENVIRONMENT, '${{ runner.environment }}', 'Windows FFmpeg 步骤须经 env 传入 RUNNER_ENVIRONMENT');
  assert.match(winFfmpegStep.run, /\$env:CI_PREBAKED_FFMPEG_DIR/, '须检测 $env:CI_PREBAKED_FFMPEG_DIR 预装目录');
  assert.match(winFfmpegStep.run, /if\s*\(\(\$env:RUNNER_ENVIRONMENT\s+-eq\s+'self-hosted'\)\s+-and\s+\$prebaked\s+-and\s+\(Test-Path\s+-LiteralPath\s+\$prebaked\s+-PathType\s+Container\)\)/, '预装 FFmpeg 仅允许在 self-hosted 运行器且目录存在时启用');
  assert.match(winFfmpegStep.run, /\$shaOk\s*=\s*\$false/, '预装 .sha256 校验须默认 Fail-Closed（$shaOk = $false）');
  assert.match(winFfmpegStep.run, /if\s*\(Test-Path\s+-LiteralPath\s+\$shaFile\s+-PathType\s+Leaf\)/, '须校验 .sha256 为常规文件');
  assert.match(winFfmpegStep.run, /try\s*\{[\s\S]*?\$raw\s*=\s*Get-Content\s+-LiteralPath\s+\$shaFile\s+-Raw[\s\S]*?\$null\s+-ne\s+\$raw[\s\S]*?-ne\s+''[\s\S]*?-ieq\s+\$env:FFMPEG_WIN_SHA256[\s\S]*?\}\s*catch\s*\{[\s\S]*?\$shaOk\s*=\s*\$false[\s\S]*?\}/, '预装 .sha256 读取须包裹 try/catch 且对 0 字节/空白做空值安全校验');
  assert.doesNotMatch(winFfmpegStep.run, /-not\s*\(\s*Test-Path[^\n]*\$shaFile[^\n]*\)\s*-or/, '严禁 .sha256 缺失时 Fail-Open 放行');
  assert.match(winFfmpegStep.run, /ffmpeg\.exe/, '须校验 ffmpeg.exe');
  assert.match(winFfmpegStep.run, /ffprobe\.exe/, '须校验 ffprobe.exe');
  assert.match(winFfmpegStep.run, /-hide_banner -version/, '复用前与安装后均须做版本校验');
  assert.match(winFfmpegStep.run, /Get-FileHash\s+\$zip\s+-Algorithm\s+SHA256/, '未命中预装目录时须保留下载与 sha256 校验回退链');
});

test('ci.yml：env-smoke-matrix 托管机在 checkout 前排除 Windows Defender 实时扫描（BE-PR420-P2-3 同构模板 + 负向变异）', () => {
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });
  const assertEnvSmokeDefender = (job) => {
    const steps = job.steps ?? [];
    const defenderIdx = steps.findIndex(s => typeof s.run === 'string' && s.run.includes('Add-MpPreference'));
    const checkoutIdx = steps.findIndex(s => String(s.uses).startsWith('actions/checkout@'));
    assert.equal(defenderIdx, 0, 'Defender 排除步骤必须是 env-smoke-matrix 的第一步');
    assert.ok(checkoutIdx > defenderIdx, 'Defender 排除步骤必须位于 actions/checkout 之前');
    const defender = steps[defenderIdx];
    assert.equal(defender.if, "runner.os == 'Windows' && runner.environment != 'self-hosted'", 'env-smoke-matrix Defender 排除步骤仅在托管 Windows 机执行');
    assert.equal(defender.shell, 'pwsh', 'env-smoke-matrix Defender 排除步骤必须显式声明 shell: pwsh');
    assert.match(defender.run, /Add-MpPreference\s+-ExclusionPath\s+\$env:GITHUB_WORKSPACE,\s*\$env:RUNNER_TEMP,\s*"\$env:LOCALAPPDATA\\npm-cache",\s*"\$env:LOCALAPPDATA\\pip"/, 'Defender 排除需覆盖 workspace、temp、npm-cache 与 pip 目录');
    assert.match(defender.run, /try\s*\{[\s\S]*Add-MpPreference[\s\S]*\}\s*catch\s*\{[\s\S]*Write-Output\s+"::warning::Defender exclusion skipped: \$_"/, 'Defender 排除须包裹 try/catch 容错告警');
  };
  assertEnvSmokeDefender(parsed.jobs['env-smoke-matrix']);
  // 负向变异：整步删除、移到 checkout 后、删 shell: pwsh 或漏掉排除路径均必红
  for (const mutate of [
    j => { j.steps = j.steps.filter(s => !s.run?.includes('Add-MpPreference')); },
    j => { const d = j.steps.shift(); j.steps.splice(1, 0, d); },
    j => { delete j.steps[0].shell; },
    j => { j.steps[0].run = j.steps[0].run.replace('$env:RUNNER_TEMP, ', ''); },
  ]) {
    const copy = structuredClone(parsed.jobs['env-smoke-matrix']);
    mutate(copy);
    assert.throws(() => assertEnvSmokeDefender(copy), assert.AssertionError);
  }
});

test('conformance-5090.yml：nightly-rebuild 先补齐全量集成测试环境（仓库 .venv + 必需能力），缺任一项直接红灯，不得静默跳过', () => {
  const parsed = parseYaml(read('.github/workflows/conformance-5090.yml'), { strict: true, uniqueKeys: true });
  const steps = parsed.jobs['nightly-rebuild'].steps;
  const prepEnv = steps.find(s => s.id === 'prep-integration-env');
  assert.ok(prepEnv && typeof prepEnv.run === 'string', 'nightly-rebuild 缺 id: prep-integration-env 环境准备步骤');
  assert.match(prepEnv.run, /^\s*set -euo pipefail\s*$/m, '环境准备步骤必须 set -euo pipefail，缺依赖时直接红灯');
  assert.match(prepEnv.run, /^\s*npm ci\s*$/m, '环境准备步骤需先按 package-lock.json 装 Node 依赖');
  assert.match(prepEnv.run, /node tools\/env\/setup\.mjs --skip-npm --skip-browser --no-hooks/, '需按 requirements.lock 建仓库 .venv');
  assert.match(prepEnv.run, /--require python:numpy\+scipy\+soundfile\+soxr\+PIL\+fontTools\+brotli/, 'Python 侧必需模块要作为前置能力，缺了 exit 3');
  assert.match(prepEnv.run, /--require ffmpeg/, 'ffmpeg / ffprobe 缺了会让 render / offscreen / film / qa 的用例静默跳过，必须前置拦截');
  assert.match(prepEnv.run, /--require browser/);
  assert.match(prepEnv.run, /--require sh/);
  // style 等域的用例要演示作品的字体子集：与 ci.yml 同口径先取锁定字体、再按仓库 .venv 子集化，缺字或缺 fontTools 同样直接红灯
  assert.deepEqual(prepEnv.run.split('\n').map(line => line.trim()).filter(line => /node tools\/fonts\//.test(line)), [
    'node tools/fonts/fetch.mjs --only barlow-condensed-black,manrope,noto-serif-cjk-sc,noto-sans-cjk-sc',
    'node tools/fonts/subset.mjs films/wonderx-m0',
    'node tools/fonts/subset.mjs films/wonderx',
  ], '字体子集：先取锁定的四款原始字体，再生成 films/wonderx-m0 与 films/wonderx 的子集');
  assert.ok(prepEnv.run.indexOf('node tools/env/setup.mjs') < prepEnv.run.indexOf('node tools/fonts/subset.mjs'), '子集化要用 setup.mjs 建好的仓库 .venv，必须排在其后');
  assert.ok(prepEnv.run.indexOf('--require sh --list') < prepEnv.run.indexOf('node tools/fonts/'), '先核对必需能力，缺依赖按环境问题报，不落到字体子集化上');
  const order = steps.map(s => s.id ?? s.uses ?? s.name);
  assert.ok(order.indexOf('prep-integration-env') < order.indexOf('nightly'), '环境准备必须在 id: nightly 之前完成');
  // 环境准备步骤不引入新的 actions，也不放宽任何时限
  assert.equal(prepEnv.uses, undefined, '环境准备只用仓库脚本，不新增第三方 action');
});

test('tools/rtx/runner-container/Dockerfile：5090 运行器镜像要带 python3-venv 与锁定 FFmpeg，且保持 Blender-free', () => {
  const text = read('tools/rtx/runner-container/Dockerfile');
  assert.match(text, /^\s+python3-venv \\$/m, '没有 python3-venv，beiming setup 的 python3 -m venv 会因缺 ensurepip 失败，Python 测试组只能报 DEPS_MISSING');
  const ci = read('.github/workflows/ci.yml');
  const url = /FFMPEG_URL:\s*(\S+)/.exec(ci)?.[1];
  const sha = /FFMPEG_SHA256:\s*([0-9a-f]{64})/.exec(ci)?.[1];
  assert.ok(url && sha, 'ci.yml 需给出锁定的 FFmpeg 压缩包与 sha256');
  assert.ok(text.includes(url), 'Dockerfile 的 FFmpeg 压缩包必须与 ci.yml 同一个锁定 URL');
  assert.ok(text.includes(sha), 'Dockerfile 的 FFmpeg sha256 必须与 ci.yml 同一个锁定值');
  assert.match(text, /echo "\$\{FFMPEG_SHA256\}\s+\/tmp\/ffmpeg\.tar\.xz" \| sha256sum -c -/, 'FFmpeg 解压前必须校验 sha256');
  assert.match(text, /ln -sf \/opt\/beiming-ffmpeg\/bin\/ffprobe \/usr\/local\/bin\/ffprobe/, 'ffprobe 也要进 PATH');
  // Blender-free 红线不因新增依赖而松动
  assert.match(text, /Anti-cheat build-time assertion/, '镜像构建末尾的反作弊 Blender 扫描必须保留');
  assert.doesNotMatch(text, /^\s*blender\s*\\?$/m, '不得安装 Blender');
  assert.doesNotMatch(text, /^\s+mesa-vulkan-drivers\s*\\?$/m, '不得装软件 Lavapipe ICD');
});

function runCommandAsync(cmd, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.once('error', reject);
    child.once('close', status => resolve({ status, stdout, stderr }));
  });
}

async function startAuthGitHttpServer(repoRootDir, expectedToken, anonymous = false) {
  const expectedB64 = expectedToken == null ? '' : Buffer.from(`x-access-token:${expectedToken}`).toString('base64');
  const seenAuthHeaders = [];
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    seenAuthHeaders.push(auth);
    if (!anonymous) {
      const parts = auth.split(' ');
      if (parts.length !== 2 || parts[0].toLowerCase() !== 'basic' || parts[1] !== expectedB64) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git-test"' });
        res.end('unauthorized');
        return;
      }
    }
    const reqChunks = [];
    req.on('data', chunk => reqChunks.push(chunk));
    req.on('end', () => {
      const reqBody = Buffer.concat(reqChunks);
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const cgi = spawn('git', ['http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: repoRootDir,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: reqUrl.pathname,
          QUERY_STRING: reqUrl.search.slice(1),
          REQUEST_METHOD: req.method || 'GET',
          CONTENT_TYPE: req.headers['content-type'] || '',
          CONTENT_LENGTH: String(reqBody.length),
          HTTP_GIT_PROTOCOL: req.headers['git-protocol'] || '',
          REMOTE_ADDR: '127.0.0.1',
          SERVER_PROTOCOL: 'HTTP/1.1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks = [];
      let cgiErr = '';
      cgi.stdout.on('data', chunk => outChunks.push(chunk));
      cgi.stderr.on('data', chunk => { cgiErr += chunk.toString('utf8'); });
      cgi.once('error', err => {
        if (!res.headersSent) res.writeHead(500);
        res.end(err.message);
      });
      cgi.once('close', code => {
        if (res.writableEnded) return;
        const raw = Buffer.concat(outChunks);
        const sepCrlf = raw.indexOf('\r\n\r\n');
        const sepLf = raw.indexOf('\n\n');
        let sepIdx = -1;
        let sepLen = 0;
        if (sepCrlf !== -1 && (sepLf === -1 || sepCrlf < sepLf)) {
          sepIdx = sepCrlf;
          sepLen = 4;
        } else if (sepLf !== -1) {
          sepIdx = sepLf;
          sepLen = 2;
        }
        if (sepIdx === -1) {
          res.writeHead(code === 0 ? 200 : 500);
          res.end(cgiErr || raw);
          return;
        }
        const headerText = raw.subarray(0, sepIdx).toString('latin1');
        const body = raw.subarray(sepIdx + sepLen);
        let statusCode = 200;
        const headers = {};
        for (const line of headerText.split(/\r?\n/)) {
          const idx = line.indexOf(':');
          if (idx === -1) continue;
          const name = line.slice(0, idx).trim();
          const value = line.slice(idx + 1).trim();
          if (name.toLowerCase() === 'status') {
            const parsedStatus = Number.parseInt(value, 10);
            if (Number.isFinite(parsedStatus)) statusCode = parsedStatus;
          } else {
            headers[name] = value;
          }
        }
        res.writeHead(statusCode, headers);
        res.end(body);
      });
      cgi.stdin.end(reqBody);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    expectedB64,
    seenAuthHeaders,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}

test('ci.yml：托管 Linux 的 apt 依赖安装步骤统一复用共用微软源清理脚本，隔离 GH_TOKEN 且脚本在隔离目录精准安全清理', async () => {
  const ciRaw = read('.github/workflows/ci.yml');
  const parsed = parseYaml(ciRaw, { strict: true, uniqueKeys: true });
  const scriptRel = 'tools/ci/clean-microsoft-apt-sources.mjs';
  const scriptPath = path.join(REPO, scriptRel);
  const cleanupCmdRe = /^\s*node\s+tools\/ci\/clean-microsoft-apt-sources\.mjs\s+--sudo\s*$/m;

  // 1) 工作流契约（P1-1 + P2-2）：仅 workflow_call 触发历史 tag 提取、紧随 checkout 排在所有检出代码执行前，并与 blender 对称隔离 GH_TOKEN
  assert.ok(fs.existsSync(scriptPath), `缺少共用清理脚本：${scriptRel}`);
  assert.doesNotMatch(ciRaw, /packages\.microsoft\.com/, 'ci.yml 不得保留内联 packages.microsoft.com 清理代码，须统一经共用脚本执行');

  const renderSteps = parsed.jobs.render.steps;
  const renderCheckoutIdx = renderSteps.findIndex(s => String(s.uses || '').startsWith('actions/checkout@'));
  const renderSetupNodeIdx = renderSteps.findIndex(s => String(s.uses || '').startsWith('actions/setup-node@'));
  const renderNpmCiIdx = renderSteps.findIndex(s => s.name === '安装 Node 依赖（按 package-lock.json）');
  const renderPrepStep = renderSteps.find(
    s => s.name === '准备历史 tag 微软 apt 源清理脚本（工作树缺失时提取）',
  );
  const renderPwStep = renderSteps.find(
    s => s.name === '安装 headless shell（playwright-core 锁定版本自带的那一版）与系统依赖',
  );
  assert.ok(renderCheckoutIdx >= 0, 'render 缺少 actions/checkout 步骤');
  assert.ok(renderPrepStep && typeof renderPrepStep.run === 'string', 'render 缺少独立的历史 tag 清理脚本提取前置步骤');
  assert.ok(renderPwStep && typeof renderPwStep.run === 'string', 'render 缺少托管 Playwright 依赖安装步骤');
  const renderPrepIdx = renderSteps.indexOf(renderPrepStep);
  assert.equal(
    renderPrepIdx,
    renderCheckoutIdx + 1,
    'render 持有 GH_TOKEN 的历史 tag 提取前置步骤必须紧随 actions/checkout 执行，避免任何检出代码先污染运行环境',
  );
  assert.ok(
    renderSetupNodeIdx > renderPrepIdx && renderNpmCiIdx > renderPrepIdx && renderPrepIdx < renderSteps.indexOf(renderPwStep),
    'render 历史 tag 提取前置步骤必须排在 setup-node、npm ci 与 Playwright 安装步骤之前',
  );
  assert.equal(
    renderPrepStep.if,
    `toJSON(inputs.from_call) != 'null' && ${HOSTED_ONLY_IF} && hashFiles('tools/ci/clean-microsoft-apt-sources.mjs') == ''`,
    "render 提取前置步骤必须限定 toJSON(inputs.from_call) != 'null'（含 from_call: false）且仅在托管浏览器工作树缺失脚本时触发",
  );
  assert.equal(renderPrepStep.env?.WORKFLOW_SHA, '${{ github.workflow_sha }}', 'render 提取前置步骤须经 env 透传 github.workflow_sha');
  assert.equal(renderPrepStep.env?.GH_TOKEN, '${{ github.token }}', 'render 提取前置步骤须经 env 透传 github.token 供历史 tag 拉取 workflow_sha');
  assert.match(renderPrepStep.run, /git fetch --no-tags --depth=1 origin "\$WORKFLOW_SHA"/, 'render 提取前置步骤须按 WORKFLOW_SHA 浅拉取');
  assert.match(renderPrepStep.run, /git show "\$WORKFLOW_SHA:tools\/ci\/clean-microsoft-apt-sources\.mjs"/, 'render 提取前置步骤须从 WORKFLOW_SHA 提取清理脚本');
  assert.match(renderPrepStep.run, /for f in cli config logger redact-json; do\n\s*git show "\$WORKFLOW_SHA:core\/foundation\/\$f\.mjs"/, 'render 提取前置步骤须同步提取 core/foundation/cli.mjs 底座及其依赖（config、logger、redact-json）');
  assert.match(renderPrepStep.run, /RUNNER_TEMP/, 'render 提取前置步骤须将提取文件落到 $RUNNER_TEMP');
  assert.doesNotMatch(renderPrepStep.run, /\bnode\b|playwright-core|\bsudo\b/, 'render 持有 GH_TOKEN 的前置提取步骤严禁执行工作树脚本或 Playwright');

  assert.equal(renderPwStep.if, HOSTED_ONLY_IF, 'render 托管 Playwright 依赖安装步骤必须排除自托管 runner');
  assert.equal(renderPwStep.env?.GH_TOKEN, undefined, 'render 执行工作树脚本与 Playwright 的步骤严禁挂载 GH_TOKEN');
  assert.equal(renderPwStep.env?.WORKFLOW_SHA, undefined, 'render 执行步骤不需要 WORKFLOW_SHA');
  assert.doesNotMatch(renderPwStep.run, /\bGH_TOKEN\b|\bWORKFLOW_SHA\b|git\s+(?:fetch|show)/, 'render 执行步骤不得自行拉取或引用 GH_TOKEN');
  assert.match(renderPwStep.run, /^set -euo pipefail$/m, 'render 托管 APT 清理步骤必须启用 set -euo pipefail');
  assert.match(renderPwStep.run, /if \[ -f tools\/ci\/clean-microsoft-apt-sources\.mjs \]; then/, 'render 执行步骤须优先复用工作树内清理脚本');
  assert.match(renderPwStep.run, cleanupCmdRe, 'render 托管 Playwright 步骤必须调用共用微软 APT 源清理脚本');
  assert.match(renderPwStep.run, /node "\$apt_clean_dir\/tools\/ci\/clean-microsoft-apt-sources\.mjs" --sudo/, 'render 执行步骤须支持回退执行 $RUNNER_TEMP 中提取的清理脚本');
  assert.ok(
    renderPwStep.run.indexOf(scriptRel) < renderPwStep.run.indexOf('playwright-core install --with-deps'),
    'render 清理脚本必须在 playwright-core install --with-deps 之前执行',
  );

  // render 与 blender 两处托管 APT 清理调用点保持对称：均仅在托管 Ubuntu 运行、零 GH_TOKEN、统一调用共用清理脚本；
  // 且 blender 以 toJSON(inputs.from_call) == 'null' 排除 workflow_call，与 renderPrepStep 的 toJSON(inputs.from_call) != 'null'（含 from_call: false）严格互补
  assert.equal(parsed.jobs.blender['runs-on'], 'ubuntu-24.04', 'blender 作业必须固定运行在 GitHub 托管 ubuntu-24.04，与 render 托管 APT 清理边界对称');
  assert.ok(
    String(parsed.jobs.blender.if || '').startsWith("toJSON(inputs.from_call) == 'null'"),
    "blender 必须排除 workflow_call（与 render 历史 tag 提取的 toJSON(inputs.from_call) != 'null' 严格互补）",
  );
  // 校验 workflow_call 哨兵互补契约：直接触发（null）跳过 renderPrepStep、运行 blender；workflow_call（含 from_call: false）均触发 renderPrepStep、跳过 blender
  for (const [fromCallVal, expectPrep, expectBlender] of [[null, false, true], [true, true, false], [false, true, false]]) {
    const serialized = JSON.stringify(fromCallVal);
    assert.equal(serialized !== 'null', expectPrep, `inputs.from_call=${serialized} 时 renderPrepStep 判定与预期不符`);
    assert.equal(serialized === 'null', expectBlender, `inputs.from_call=${serialized} 时 blender 判定与预期不符`);
  }
  const blenderAptStep = parsed.jobs.blender.steps.find(s => s.name === '安装 Blender 无头运行所需的系统库');
  assert.ok(blenderAptStep && typeof blenderAptStep.run === 'string', 'blender 缺少系统库 apt 安装步骤');
  assert.equal(blenderAptStep.env?.GH_TOKEN, undefined, 'blender 系统库安装步骤严禁挂载 GH_TOKEN');
  assert.equal(blenderAptStep.env?.WORKFLOW_SHA, undefined, 'blender 系统库安装步骤不应残留 WORKFLOW_SHA 环境变量');
  assert.doesNotMatch(blenderAptStep.run, /\bWORKFLOW_SHA\b|\bGH_TOKEN\b|git\s+(?:fetch|show)/, 'blender 系统库安装步骤不应残留历史 ref 回退块');
  assert.match(blenderAptStep.run, /^set -euo pipefail$/m, 'blender 托管 APT 清理步骤必须启用 set -euo pipefail');
  assert.match(blenderAptStep.run, cleanupCmdRe, 'blender 系统库步骤必须直接调用共用微软 APT 源清理脚本');
  assert.ok(
    blenderAptStep.run.indexOf(scriptRel) < blenderAptStep.run.indexOf('sudo apt-get update'),
    'blender 清理脚本必须在 sudo apt-get update 之前执行',
  );

  // 脚本与工作流步骤 shell 语法均须通过真实解析器校验
  const syntaxCheck = spawnSync(process.execPath, ['--check', scriptPath], { encoding: 'utf8' });
  assert.equal(syntaxCheck.status, 0, `${scriptRel} 语法校验失败：${syntaxCheck.stderr}`);
  if (process.platform !== 'win32') {
    for (const [label, step] of [['render-prep', renderPrepStep], ['render-pw', renderPwStep], ['blender', blenderAptStep]]) {
      const shCheck = spawnSync('bash', ['-n'], { input: step.run, encoding: 'utf8' });
      assert.equal(shCheck.status, 0, `${label} 清理步骤 bash 语法校验失败：${shCheck.stderr}`);
    }
  }

  // 2) 隔离临时目录功能实跑（覆盖既有基线 + P1-2 symlink/原子写失败 + P1-3 URL hostname 精确判定 + P1-4 严格文件名规范/DEB822 多 URI 逐 token 剔除）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-apt-clean-'));
  const aptDir = path.join(tmp, 'sources.list.d');
  const outsideDir = path.join(tmp, 'outside');
  const roAptDir = path.join(tmp, 'readonly-sources.list.d');
  const unreadablePath = path.join(aptDir, 'secret-unrelated.list');
  const canTestPosixPerms = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;

  try {
    // ⑤ 缺失目录（ENOENT）安全返回 0，不抛错
    const missingRes = spawnSync(process.execPath, [scriptPath, '--dir', path.join(tmp, 'no-such-dir')], { encoding: 'utf8' });
    assert.equal(missingRes.status, 0, `缺失目录应安全返回 0：${missingRes.stderr}`);

    fs.mkdirSync(aptDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // ① 混合 Ubuntu + 微软 deb822 .sources：仅删微软 stanza，完整保留 Ubuntu stanza
    const ubuntuStanza = [
      'Types: deb',
      'URIs: http://archive.ubuntu.com/ubuntu/',
      'Suites: noble noble-updates',
      'Components: main universe',
      'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg',
    ].join('\n');
    const msStanza = [
      'Types: deb',
      'URIs: https://packages.microsoft.com/ubuntu/24.04/prod',
      'Suites: noble',
      'Components: main',
      'Signed-By: /usr/share/keyrings/microsoft-prod.gpg',
    ].join('\n');
    const mixedSourcesPath = path.join(aptDir, 'mixed.sources');
    fs.writeFileSync(mixedSourcesPath, `${ubuntuStanza}\n\n${msStanza}\n`, 'utf8');

    // 纯微软 deb822 .sources（含折叠多行多条微软 URIs、大小写与端口）：整文件删除
    const pureMsSourcesPath = path.join(aptDir, 'microsoft-folded.sources');
    fs.writeFileSync(
      pureMsSourcesPath,
      '# Microsoft prod\nTypes: deb\nURIs:\n https://packages.microsoft.com/ubuntu/24.04/prod\n HTTP://PACKAGES.MICROSOFT.COM:443/repos/code\nSuites: noble\nComponents: main\n',
      'utf8',
    );

    // P1-4：DEB822 单 stanza 多 URI（单行多 URI 与折叠续行多 URI）仅剔除微软 token，完整保留健康 URI 与其余字段
    const multiUriInlinePath = path.join(aptDir, 'multi-uri-inline.sources');
    fs.writeFileSync(
      multiUriInlinePath,
      [
        'Types: deb',
        'URIs: http://archive.ubuntu.com/ubuntu/ https://packages.microsoft.com/ubuntu/24.04/prod',
        'Suites: noble',
        'Components: main universe',
        'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg',
        '',
      ].join('\n'),
      'utf8',
    );
    const multiUriFoldedPath = path.join(aptDir, 'multi-uri-folded.sources');
    fs.writeFileSync(
      multiUriFoldedPath,
      [
        'Types: deb',
        'URIs:',
        ' http://archive.ubuntu.com/ubuntu/',
        ' https://packages.microsoft.com/ubuntu/24.04/prod',
        ' http://security.ubuntu.com/ubuntu/',
        'Suites: noble noble-updates',
        'Components: main',
        'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg',
        '',
      ].join('\n'),
      'utf8',
    );

    // ② 仅注释提及微软的 .list 与 .sources（以及行内注释提及微软的活动 .list）：必须保持完整不删
    const commentListPath = path.join(aptDir, 'comment-only.list');
    const commentListRaw = '# disabled: deb [arch=amd64] https://packages.microsoft.com/ubuntu/24.04/prod noble main\n';
    fs.writeFileSync(commentListPath, commentListRaw, 'utf8');

    const commentSourcesPath = path.join(aptDir, 'comment-only.sources');
    const commentSourcesRaw = [
      '# Types: deb',
      '# URIs: https://packages.microsoft.com/ubuntu/24.04/prod',
      'Types: deb',
      'URIs: http://security.ubuntu.com/ubuntu/',
      'Suites: noble-security',
      'Components: main',
      '',
    ].join('\n');
    fs.writeFileSync(commentSourcesPath, commentSourcesRaw, 'utf8');

    const pureCommentSourcesPath = path.join(aptDir, 'pure-comment.sources');
    const pureCommentSourcesRaw = '# Types: deb\n# URIs: https://packages.microsoft.com/ubuntu/24.04/prod\n# Suites: noble\n';
    fs.writeFileSync(pureCommentSourcesPath, pureCommentSourcesRaw, 'utf8');

    const inlineCommentListPath = path.join(aptDir, 'inline-comment.list');
    const inlineCommentListRaw = 'deb http://archive.ubuntu.com/ubuntu noble main # note packages.microsoft.com\n';
    fs.writeFileSync(inlineCommentListPath, inlineCommentListRaw, 'utf8');

    // P1-3：URL 路径与 signed-by 提及 packages.microsoft.com 严禁误判；真实 host（含大写与端口）准确清理
    const mirrorPathListPath = path.join(aptDir, 'mirror-path-only.list');
    const mirrorPathListRaw = [
      'deb https://mirror.example/packages.microsoft.com/ubuntu noble main',
      'deb [arch=amd64 signed-by=/etc/apt/keyrings/packages.microsoft.com.gpg] https://mirror.example/ubuntu noble main',
      'deb-src [arch=amd64 signed-by=/etc/apt/keyrings/packages.microsoft.com.gpg] https://mirror.example/ubuntu noble main',
      '',
    ].join('\n');
    fs.writeFileSync(mirrorPathListPath, mirrorPathListRaw, 'utf8');

    const mirrorPathSourcesPath = path.join(aptDir, 'mirror-path-only.sources');
    const mirrorPathSourcesRaw = [
      'Types: deb',
      'URIs: https://mirror.example/packages.microsoft.com/ubuntu',
      'Suites: noble',
      'Components: main',
      'Signed-By: /etc/apt/keyrings/packages.microsoft.com.gpg',
      '',
    ].join('\n');
    fs.writeFileSync(mirrorPathSourcesPath, mirrorPathSourcesRaw, 'utf8');

    // 混合 .list（健康镜像 + 路径/signed-by 含微软字样 + P2-3 双引号 URI / 选项块内嵌 ] / FQDN trailing dot 正反例）
    const mixedListPath = path.join(aptDir, 'mixed.list');
    fs.writeFileSync(
      mixedListPath,
      [
        '# mixed sources',
        'deb http://archive.ubuntu.com/ubuntu noble main',
        'deb [arch=amd64 signed-by=/etc/apt/keyrings/packages.microsoft.com.gpg] https://mirror.example/ubuntu noble main',
        'deb "https://mirror.example/packages.microsoft.com/ubuntu" noble main',
        'deb [arch=amd64 signed-by=/etc/apt/keys/a]b.gpg] https://mirror.example/ubuntu noble main',
        'deb [arch=amd64 signed-by=/etc/apt/keys/a]b.gpg] "https://mirror.example/ubuntu" noble main',
        'deb https://packages.microsoft.com.evil.example/ubuntu noble main',
        'deb https://packages.microsoft.com../ubuntu noble main',
        'deb [arch=amd64] https://mirror.example/repo[1]/ubuntu noble main',
        'deb [arch=amd64] https://packages.microsoft.com/repos/code stable main',
        'deb [arch=amd64] HTTP://PACKAGES.MICROSOFT.COM:443/ubuntu/24.04/prod noble main',
        'deb "https://packages.microsoft.com/ubuntu/24.04/prod" noble main',
        'deb-src "HTTPS://PACKAGES.MICROSOFT.COM.:443/ubuntu/24.04/prod" noble main',
        'deb [arch=amd64 signed-by=/etc/apt/keys/a]b.gpg] https://packages.microsoft.com/ubuntu/24.04/prod noble main',
        'deb [arch=amd64 signed-by=/etc/apt/keys/a]b.gpg] "https://packages.microsoft.com./ubuntu/24.04/prod" noble main',
        'deb [signed-by="/etc/apt/keys/a] b.gpg" arch=amd64] https://packages.microsoft.com/repos/code stable main',
        'deb [arch=amd64] https://packages.microsoft.com/repo[1]/ubuntu noble main',
        'deb https://packages.microsoft.com./ubuntu/24.04/prod noble main',
        '',
      ].join('\n'),
      'utf8',
    );

    // P2-3：DEB822 .sources 同样识别大小写不敏感 FQDN trailing dot
    const fqdnSourcesPath = path.join(aptDir, 'fqdn-trailing-dot.sources');
    fs.writeFileSync(
      fqdnSourcesPath,
      [
        'Types: deb',
        'URIs: http://archive.ubuntu.com/ubuntu/ https://PACKAGES.MICROSOFT.COM./ubuntu/24.04/prod',
        'Suites: noble',
        'Components: main',
        '',
      ].join('\n'),
      'utf8',
    );

    // P2-3：直接单元测试 ACTIVE_SOURCE_RE / isMicrosoftUri / extractListLineUri 边界正反例
    assert.equal(ACTIVE_SOURCE_RE.test('.unused.list'), false, '隐藏 .list 文件必须被 ACTIVE_SOURCE_RE 拒绝');
    assert.equal(ACTIVE_SOURCE_RE.test('.hidden.sources'), false, '隐藏 .sources 文件必须被 ACTIVE_SOURCE_RE 拒绝');
    assert.equal(ACTIVE_SOURCE_RE.test('.list'), false, '无主干名 .list 必须被 ACTIVE_SOURCE_RE 拒绝');
    assert.equal(ACTIVE_SOURCE_RE.test('a.list'), true, '单字符常规 .list 文件名应允许');
    assert.equal(isMicrosoftUri('https://packages.microsoft.com./ubuntu/24.04/prod'), true, 'FQDN trailing dot 应识别为微软源');
    assert.equal(isMicrosoftUri('HTTPS://PACKAGES.MICROSOFT.COM.:443/repos/code'), true, '大写 FQDN trailing dot + 端口应识别为微软源');
    assert.equal(isMicrosoftUri('https://packages.microsoft.com../ubuntu/24.04/prod'), false, '非法双点域名不应误判为微软源');
    assert.equal(isMicrosoftUri('https://packages.microsoft.com.evil.example/ubuntu'), false, '前缀相似域名不应误判为微软源');
    assert.equal(
      extractListLineUri('deb [arch=amd64 signed-by=/etc/apt/keys/a]b.gpg] "https://packages.microsoft.com./ubuntu/24.04/prod" noble main'),
      'https://packages.microsoft.com./ubuntu/24.04/prod',
      '含内嵌 ] 选项块与双引号 URI 应准确提取 URI',
    );

    // P2-1：私密 0600 与 0640 混合源在非 sudo 原子替换后必须严格保留原权限位（绝不放宽为 0644）
    const secretMixedListPath = path.join(aptDir, 'secret-0600-mixed.list');
    const secretMixedSourcesPath = path.join(aptDir, 'secret-0600-mixed.sources');
    const groupMixedListPath = path.join(aptDir, 'group-0640-mixed.list');
    if (canTestPosixPerms) {
      fs.writeFileSync(
        secretMixedListPath,
        'deb https://private.example/ubuntu noble main\ndeb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n',
        { encoding: 'utf8', mode: 0o600 },
      );
      fs.chmodSync(secretMixedListPath, 0o600);
      fs.writeFileSync(secretMixedSourcesPath, `${ubuntuStanza}\n\n${msStanza}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(secretMixedSourcesPath, 0o600);
      fs.writeFileSync(
        groupMixedListPath,
        'deb https://private.example/ubuntu noble main\ndeb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n',
        { encoding: 'utf8', mode: 0o640 },
      );
      fs.chmodSync(groupMixedListPath, 0o640);
    }

    // ③ + P1-4 + P2-3：非活动后缀与 APT 忽略文件名（隐藏点文件、大写后缀、含空格/括号）：即使正文含 packages.microsoft.com 也必须忽略不删不改
    const ignoredFiles = [
      ['.unused.list', 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n'],
      ['.hidden.sources', `${msStanza}\n`],
      ['.list', 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n'],
      ['microsoft-prod.list.bak', 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n'],
      ['microsoft-prod.sources.save', `${msStanza}\n`],
      ['microsoft.gpg', 'packages.microsoft.com keyring placeholder\n'],
      ['archived.LIST', 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n'],
      ['backup.SOURCES', `${msStanza}\n`],
      ['copy (1).list', 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n'],
    ];
    for (const [name, body] of ignoredFiles) {
      fs.writeFileSync(path.join(aptDir, name), body, 'utf8');
    }

    // ④ 纯微软 .list：整文件删除
    const pureMsListPath = path.join(aptDir, 'microsoft-prod.list');
    fs.writeFileSync(
      pureMsListPath,
      '# Microsoft repo\ndeb [arch=amd64] https://packages.microsoft.com/ubuntu/24.04/prod noble main\n',
      'utf8',
    );

    // P1-2：指向 --dir 外混合与纯微软原件的 symlink，必须安全跳过，严禁越界覆写或删除外部原件
    const outsideMixedPath = path.join(outsideDir, 'outside-mixed.list');
    const outsideMixedRaw = 'deb http://archive.ubuntu.com/ubuntu noble main\ndeb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n';
    const outsidePurePath = path.join(outsideDir, 'outside-pure.list');
    const outsidePureRaw = 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n';
    const symlinkMixedPath = path.join(aptDir, 'symlink-mixed.list');
    const symlinkPurePath = path.join(aptDir, 'symlink-pure.list');
    if (process.platform !== 'win32') {
      fs.writeFileSync(outsideMixedPath, outsideMixedRaw, 'utf8');
      fs.writeFileSync(outsidePurePath, outsidePureRaw, 'utf8');
      fs.symlinkSync(outsideMixedPath, symlinkMixedPath);
      fs.symlinkSync(outsidePurePath, symlinkPurePath);
    }

    // ⑥ 不可读无关活动文件（POSIX chmod 0o000，非 root 下验证 EACCES 温和跳过不崩溃）
    if (canTestPosixPerms) {
      fs.writeFileSync(unreadablePath, 'deb http://private.example/ubuntu noble main\n', 'utf8');
      fs.chmodSync(unreadablePath, 0o000);
    }

    const res = spawnSync(process.execPath, [scriptPath, '--dir', aptDir], { encoding: 'utf8' });
    assert.equal(res.status, 0, `隔离目录清理应退出 0，stderr=${res.stderr}`);

    // 校验 ① 混合 .sources 仅保留 Ubuntu stanza，纯微软 .sources 已删除
    assert.ok(fs.existsSync(mixedSourcesPath), '混合 Ubuntu+微软 .sources 必须保留文件');
    assert.equal(fs.readFileSync(mixedSourcesPath, 'utf8'), `${ubuntuStanza}\n`, '混合 .sources 应精准删除微软 stanza 并完整保留 Ubuntu stanza');
    assert.equal(fs.existsSync(pureMsSourcesPath), false, '纯微软 deb822 .sources 应整文件删除');

    // 校验 P1-4 DEB822 单 stanza 多 URI 逐 token 剔除
    assert.equal(
      fs.readFileSync(multiUriInlinePath, 'utf8'),
      [
        'Types: deb',
        'URIs: http://archive.ubuntu.com/ubuntu/',
        'Suites: noble',
        'Components: main universe',
        'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg',
        '',
      ].join('\n'),
      'DEB822 单行多 URI 应仅移除微软 token 并完整保留健康镜像与其余字段',
    );
    assert.equal(
      fs.readFileSync(multiUriFoldedPath, 'utf8'),
      [
        'Types: deb',
        'URIs: http://archive.ubuntu.com/ubuntu/ http://security.ubuntu.com/ubuntu/',
        'Suites: noble noble-updates',
        'Components: main',
        'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg',
        '',
      ].join('\n'),
      'DEB822 折叠续行多 URI 应仅移除微软 token 并完整保留健康镜像与其余字段',
    );

    // 校验 ② + P1-3 注释、路径、signed-by 含微软字样均不被误判；混合 .list 精准剔除真实微软 host
    assert.equal(fs.readFileSync(commentListPath, 'utf8'), commentListRaw, '仅注释含微软的 .list 严禁修改或删除');
    assert.equal(fs.readFileSync(commentSourcesPath, 'utf8'), commentSourcesRaw, '含注释微软行的 .sources 严禁修改或删除');
    assert.equal(fs.readFileSync(pureCommentSourcesPath, 'utf8'), pureCommentSourcesRaw, '纯注释含微软的 .sources 严禁修改或删除');
    assert.equal(fs.readFileSync(inlineCommentListPath, 'utf8'), inlineCommentListRaw, '行内注释提及微软的非微软 .list 严禁修改或删除');
    assert.equal(fs.readFileSync(mirrorPathListPath, 'utf8'), mirrorPathListRaw, 'URL 路径或 signed-by 含 packages.microsoft.com 的 .list 严禁误判');
    assert.equal(fs.readFileSync(mirrorPathSourcesPath, 'utf8'), mirrorPathSourcesRaw, 'URL 路径或 Signed-By 含 packages.microsoft.com 的 .sources 严禁误判');
    assert.equal(
      fs.readFileSync(mixedListPath, 'utf8'),
      [
        '# mixed sources',
        'deb http://archive.ubuntu.com/ubuntu noble main',
        'deb [arch=amd64 signed-by=/etc/apt/keyrings/packages.microsoft.com.gpg] https://mirror.example/ubuntu noble main',
        'deb "https://mirror.example/packages.microsoft.com/ubuntu" noble main',
        'deb [arch=amd64 signed-by=/etc/apt/keys/a]b.gpg] https://mirror.example/ubuntu noble main',
        'deb [arch=amd64 signed-by=/etc/apt/keys/a]b.gpg] "https://mirror.example/ubuntu" noble main',
        'deb https://packages.microsoft.com.evil.example/ubuntu noble main',
        'deb https://packages.microsoft.com../ubuntu noble main',
        'deb [arch=amd64] https://mirror.example/repo[1]/ubuntu noble main',
        '',
      ].join('\n'),
      '混合 .list 应精准剔除含双引号 URI、内嵌 ] 选项块与 FQDN trailing dot 的微软源，完整保留健康源与反例',
    );
    assert.equal(
      fs.readFileSync(fqdnSourcesPath, 'utf8'),
      [
        'Types: deb',
        'URIs: http://archive.ubuntu.com/ubuntu/',
        'Suites: noble',
        'Components: main',
        '',
      ].join('\n'),
      'DEB822 .sources 应剔除大小写不敏感的 FQDN trailing dot 微软源',
    );
    if (canTestPosixPerms) {
      assert.equal(fs.readFileSync(secretMixedListPath, 'utf8'), 'deb https://private.example/ubuntu noble main\n', '0600 混合 .list 应精准清理微软源');
      assert.equal(fs.statSync(secretMixedListPath).mode & 0o7777, 0o600, '0600 混合 .list 原子替换后权限必须严格保留为 0600');
      assert.equal(fs.readFileSync(secretMixedSourcesPath, 'utf8'), `${ubuntuStanza}\n`, '0600 混合 .sources 应精准清理微软 stanza');
      assert.equal(fs.statSync(secretMixedSourcesPath).mode & 0o7777, 0o600, '0600 混合 .sources 原子替换后权限必须严格保留为 0600');
      assert.equal(fs.statSync(groupMixedListPath).mode & 0o7777, 0o640, '0640 混合 .list 原子替换后权限必须严格保留为 0640');
    }

    // 校验 ③ + P1-4 非活动后缀及大写/含空格括号文件均未删除且内容原封不动
    for (const [name, body] of ignoredFiles) {
      const p = path.join(aptDir, name);
      assert.ok(fs.existsSync(p), `APT 忽略文件 ${name} 不得被删除`);
      assert.equal(fs.readFileSync(p, 'utf8'), body, `APT 忽略文件 ${name} 内容不得被改动`);
    }

    // 校验 ④ 纯微软 .list 已整文件删除
    assert.equal(fs.existsSync(pureMsListPath), false, '纯微软 .list 应整文件删除');

    // 校验 P1-2 symlink 跳过且外部原件完好
    if (process.platform !== 'win32') {
      assert.ok(fs.lstatSync(symlinkMixedPath).isSymbolicLink(), '指向外部混合文件的 symlink 必须保持原样不被覆写');
      assert.ok(fs.lstatSync(symlinkPurePath).isSymbolicLink(), '指向外部纯微软文件的 symlink 必须保持原样不被删除');
      assert.equal(fs.readFileSync(outsideMixedPath, 'utf8'), outsideMixedRaw, '目录外混合原件内容严禁被越界改写');
      assert.equal(fs.readFileSync(outsidePurePath, 'utf8'), outsidePureRaw, '目录外纯微软原件内容严禁被越界修改或删除');
    }

    // 校验 ⑥ 不可读无关文件跳过并打印温和提示，文件仍存在
    if (canTestPosixPerms) {
      assert.ok(fs.existsSync(unreadablePath), '不可读无关文件不得被删除');
      assert.match(res.stderr, /skipping unreadable apt source.*secret-unrelated\.list.*(?:EACCES|EPERM)/, '遇不可读文件应打印温和提示并跳过');
    }

    // 校验 P1-2 写失败边界（非 sudo 只读目录）：非零退出、原文件字节级完好未截断、无残留临时文件
    if (canTestPosixPerms) {
      fs.mkdirSync(roAptDir, { recursive: true });
      const roMixedPath = path.join(roAptDir, 'mixed-ro.list');
      const roMixedRaw = 'deb http://archive.ubuntu.com/ubuntu noble main\ndeb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n';
      fs.writeFileSync(roMixedPath, roMixedRaw, 'utf8');
      fs.chmodSync(roAptDir, 0o555);
      const roRes = spawnSync(process.execPath, [scriptPath, '--dir', roAptDir], { encoding: 'utf8' });
      assert.notEqual(roRes.status, 0, '只读目录无法创建原子临时文件时应非零退出');
      assert.equal(fs.readFileSync(roMixedPath, 'utf8'), roMixedRaw, '写失败时原文件必须字节级完好，严禁截断损坏');
      assert.deepEqual(fs.readdirSync(roAptDir), ['mixed-ro.list'], '写失败后不得残留任何临时文件');
    }

    // 校验 P1-2 sudo 路径原子替换与失败清理（通过受控 mock sudo shim，严禁调用 tee）
    if (process.platform !== 'win32') {
      const mockBin = path.join(tmp, 'mock-sudo-bin');
      const sudoLog = path.join(tmp, 'sudo-calls.log');
      const sudoAptDir = path.join(tmp, 'sudo-sources.list.d');
      fs.mkdirSync(mockBin, { recursive: true });
      fs.mkdirSync(sudoAptDir, { recursive: true });
      const sudoShim = path.join(mockBin, 'sudo');
      fs.writeFileSync(
        sudoShim,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          `printf '%s\\n' "$*" >> "${sudoLog}"`,
          'if [ "${1:-}" = "tee" ]; then',
          '  echo "forbidden sudo tee" >&2',
          '  exit 99',
          'fi',
          'if [ "${1:-}" = "mv" ] && [ "${MOCK_SUDO_FAIL_MV:-0}" = "1" ]; then',
          '  echo "simulated mv failure" >&2',
          '  exit 1',
          'fi',
          'exec "$@"',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      const sudoMixedPath = path.join(sudoAptDir, 'sudo-mixed.list');
      const sudoMixedRaw = 'deb http://archive.ubuntu.com/ubuntu noble main\ndeb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n';
      fs.writeFileSync(sudoMixedPath, sudoMixedRaw, 'utf8');
      fs.chmodSync(sudoMixedPath, 0o644);
      const sudoSecretPath = path.join(sudoAptDir, 'sudo-secret-0600.list');
      const sudoSecretRaw = 'deb https://private.example/ubuntu noble main\ndeb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n';
      fs.writeFileSync(sudoSecretPath, sudoSecretRaw, { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(sudoSecretPath, 0o600);
      const sudoMixedStat = fs.statSync(sudoMixedPath);
      const sudoOwnerFlags = `-o ${sudoMixedStat.uid} -g ${sudoMixedStat.gid}`;
      const sudoEnv = { ...process.env, PATH: `${mockBin}:${process.env.PATH || ''}` };

      // 模拟 mv 失败：原文件完好且清理同目录临时文件
      const failSudoRes = spawnSync(process.execPath, [scriptPath, '--dir', sudoAptDir, '--sudo'], {
        env: { ...sudoEnv, MOCK_SUDO_FAIL_MV: '1' },
        encoding: 'utf8',
      });
      assert.notEqual(failSudoRes.status, 0, 'sudo 原子替换 mv 失败时应非零退出');
      assert.equal(fs.readFileSync(sudoMixedPath, 'utf8'), sudoMixedRaw, 'sudo 原子替换失败时原文件必须字节级完好');
      assert.equal(fs.readFileSync(sudoSecretPath, 'utf8'), sudoSecretRaw, 'sudo 原子替换失败时私密原文件必须字节级完好');
      assert.deepEqual(fs.readdirSync(sudoAptDir).sort(), ['sudo-mixed.list', 'sudo-secret-0600.list'], 'sudo 原子替换失败后必须清理同目录临时文件');
      const failCalls = fs.readFileSync(sudoLog, 'utf8');
      assert.doesNotMatch(failCalls, /^tee\b/m, 'sudo 改写严禁调用 tee');
      assert.match(failCalls, new RegExp(`^install -m 0644 ${sudoOwnerFlags} -- `, 'm'), 'sudo 改写须保留原 0644 权限与 uid:gid 属主');
      assert.match(failCalls, /^mv -f -- /m, 'sudo 改写须通过 mv -f 原子替换目标文件');
      assert.match(failCalls, /^rm -f -- /m, 'sudo 原子替换失败后须通过 rm -f 清理同目录临时文件');

      // 正常 sudo 原子替换成功：0644 与 0600 混合源各自严格保留原权限与属主且无临时文件残留
      fs.writeFileSync(sudoLog, '', 'utf8');
      const okSudoRes = spawnSync(process.execPath, [scriptPath, '--dir', sudoAptDir, '--sudo'], {
        env: sudoEnv,
        encoding: 'utf8',
      });
      assert.equal(okSudoRes.status, 0, `sudo 原子替换正常路径应退出 0，stderr=${okSudoRes.stderr}`);
      assert.equal(fs.readFileSync(sudoMixedPath, 'utf8'), 'deb http://archive.ubuntu.com/ubuntu noble main\n', 'sudo 原子替换应精准保留健康源');
      assert.equal(fs.statSync(sudoMixedPath).mode & 0o7777, 0o644, 'sudo 原子替换后 0644 原权限应保持不变');
      assert.equal(fs.readFileSync(sudoSecretPath, 'utf8'), 'deb https://private.example/ubuntu noble main\n', 'sudo 原子替换应精准清理 0600 私密混合源');
      assert.equal(fs.statSync(sudoSecretPath).mode & 0o7777, 0o600, 'sudo 原子替换后 0600 私密混合源权限必须严格保留为 0600');
      const okCalls = fs.readFileSync(sudoLog, 'utf8');
      assert.match(okCalls, new RegExp(`^install -m 0600 ${sudoOwnerFlags} -- `, 'm'), 'sudo 改写 0600 私密源须以 -m 0600 与原属主直写临时文件，无 0644 暴露窗口');
      assert.deepEqual(fs.readdirSync(sudoAptDir).sort(), ['sudo-mixed.list', 'sudo-secret-0600.list'], 'sudo 原子替换成功后不得残留临时文件');

      // P2-4：O_NOFOLLOW 拒绝符号链接（即使指向不可读文件也不触发 sudo），以及 --sudo 下 EACCES 经数组参数 execFile 特权读清理
      if (canTestPosixPerms) {
        const privAptDir = path.join(tmp, 'priv-sudo-sources.list.d');
        const privOutside = path.join(tmp, 'priv-outside-secret.list');
        fs.mkdirSync(privAptDir, { recursive: true });
        const rootPurePath = path.join(privAptDir, 'root-pure.list');
        const rootMixedPath = path.join(privAptDir, 'root-mixed.list');
        const rootKeepPath = path.join(privAptDir, 'root-keep.list');
        const privSymlinkPath = path.join(privAptDir, 'symlink-to-secret.list');
        const privContentMap = new Map([
          [rootPurePath, 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n'],
          [rootMixedPath, 'deb https://internal.example/ubuntu noble main\ndeb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n'],
          [rootKeepPath, 'deb https://internal.example/ubuntu noble main\n'],
        ]);
        for (const [p, body] of privContentMap) {
          fs.writeFileSync(p, body, 'utf8');
          fs.chmodSync(p, 0o000);
        }
        fs.writeFileSync(privOutside, 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n', 'utf8');
        fs.chmodSync(privOutside, 0o000);
        fs.symlinkSync(privOutside, privSymlinkPath);

        try {
          // O_NOFOLLOW 直接拒绝指向不可读文件的 symlink，零 sudo 调用
          const nofollowCalls = [];
          const symlinkLoaded = readActiveSourceFile(privSymlinkPath, {
            useSudo: true,
            execFile: (cmd, args) => {
              nofollowCalls.push([cmd, args]);
              throw new Error('symlink 不得触发特权读');
            },
          });
          assert.equal(symlinkLoaded, null, 'O_NOFOLLOW 必须直接拒绝符号链接并返回 null');
          assert.deepEqual(nofollowCalls, [], '遇符号链接时严禁进入 sudo 特权读路径');

          // --sudo 模式下通过注入数组参数 execFile stub 特权读 EACCES 文件并按原语义删除/重写/跳过
          const execCalls = [];
          const sudoStub = (cmd, args) => {
            assert.equal(cmd, 'sudo', '特权操作必须经 sudo 数组参数调用');
            assert.ok(Array.isArray(args), '特权操作参数必须为数组，严禁 shell 拼接');
            execCalls.push(args);
            const sub = args[0];
            if (sub === 'cat') {
              assert.equal(args[1], '--', 'sudo cat 必须使用 -- 分隔路径');
              const target = args[2];
              assert.ok(privContentMap.has(target), `特权读不得越界读取未知文件：${target}`);
              return privContentMap.get(target);
            }
            if (sub === 'rm') {
              const target = args[args.length - 1];
              fs.rmSync(target, { force: true });
              return '';
            }
            if (sub === 'install') {
              const sepIdx = args.indexOf('--');
              assert.ok(sepIdx > 0, 'sudo install 必须带 -- 分隔符');
              const modeIdx = args.indexOf('-m');
              const modeVal = Number.parseInt(args[modeIdx + 1], 8);
              const src = args[sepIdx + 1];
              const dst = args[sepIdx + 2];
              const data = fs.readFileSync(src, 'utf8');
              fs.writeFileSync(dst, data, { encoding: 'utf8', mode: 0o600 });
              fs.chmodSync(dst, modeVal);
              return '';
            }
            if (sub === 'mv') {
              const sepIdx = args.indexOf('--');
              fs.renameSync(args[sepIdx + 1], args[sepIdx + 2]);
              return '';
            }
            throw new Error(`unexpected sudo subcommand: ${args.join(' ')}`);
          };

          const rootMixedStatBefore = fs.lstatSync(rootMixedPath);
          const privRes = cleanMicrosoftAptSources({
            dir: privAptDir,
            useSudo: true,
            log: () => {},
            warn: () => {},
            execFile: sudoStub,
          });
          assert.deepEqual(privRes.skipped, [], '--sudo 模式下不可读普通源文件不得静默跳过');
          assert.deepEqual(privRes.removed, [rootPurePath], '--sudo 特权读应删除不可读纯微软源');
          assert.deepEqual(privRes.updated, [rootMixedPath], '--sudo 特权读应精准重写不可读混合微软源');
          assert.equal(fs.existsSync(rootPurePath), false, '不可读纯微软源应已删除');
          assert.equal(fs.existsSync(rootKeepPath), true, '不可读非微软源应保持存在');
          assert.equal(fs.lstatSync(rootMixedPath).mode & 0o7777, 0o000, '不可读混合源经 sudo 替换后应严格保留原权限位');
          fs.chmodSync(rootMixedPath, 0o600);
          assert.equal(fs.readFileSync(rootMixedPath, 'utf8'), 'deb https://internal.example/ubuntu noble main\n', '不可读混合源应精准移除微软行并保留健康源');
          assert.ok(fs.lstatSync(privSymlinkPath).isSymbolicLink(), '指向目录外不可读文件的 symlink 必须跳过不删不改');
          assert.equal(
            execCalls.some(a => a[0] === 'cat' && a[2] === rootPurePath),
            true,
            '应通过数组参数 sudo cat -- <path> 读取不可读源文件',
          );
          assert.equal(
            execCalls.some(
              a => a[0] === 'install'
                && a[1] === '-m'
                && a[2] === '0000'
                && a[3] === '-o'
                && a[4] === String(rootMixedStatBefore.uid)
                && a[5] === '-g'
                && a[6] === String(rootMixedStatBefore.gid),
            ),
            true,
            'sudo 重写不可读混合源须保留原权限位与 uid:gid 属主',
          );
          assert.equal(
            execCalls.some(a => a.includes(privSymlinkPath) || a.includes(privOutside)),
            false,
            'symlink 及其外部目标严禁出现在任何 sudo 调用参数中',
          );

          // 非 --sudo 模式遇不可读文件仍优雅跳过，不抛错
          const nonSudoWarnings = [];
          const nonSudoRes = cleanMicrosoftAptSources({
            dir: privAptDir,
            useSudo: false,
            log: () => {},
            warn: msg => nonSudoWarnings.push(msg),
          });
          assert.deepEqual(nonSudoRes.skipped, [rootKeepPath], '非 --sudo 模式遇不可读文件应记录到 skipped 并温和跳过');
          assert.match(nonSudoWarnings.join('\n'), /skipping unreadable apt source.*root-keep\.list.*(?:EACCES|EPERM)/, '非 --sudo 模式应打印温和跳过提示');
        } finally {
          for (const p of [rootPurePath, rootMixedPath, rootKeepPath, privOutside]) {
            if (fs.existsSync(p)) fs.chmodSync(p, 0o600);
          }
        }
      }
    }

    // 3) 历史 tag 回退路径实跑（POSIX + P2-5）：起本地鉴权 HTTP git 服务，验证非空 GH_TOKEN 实际发送 x-access-token Basic 认证头且破坏/缺失认证必败，再在零 GH_TOKEN 下跑清理与 Playwright 步骤
    if (process.platform !== 'win32') {
      const gitEnv = {
        ...process.env,
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}`,
        GIT_AUTHOR_NAME: 'CI Test',
        GIT_AUTHOR_EMAIL: 'ci-test@example.invalid',
        GIT_COMMITTER_NAME: 'CI Test',
        GIT_COMMITTER_EMAIL: 'ci-test@example.invalid',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      };
      for (const proxyVar of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']) {
        delete gitEnv[proxyVar];
      }
      const git = (cwd, args) => {
        const r = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
        assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
        return r.stdout.trim();
      };
      const httpGitRoot = path.join(tmp, 'http-git-root');
      const originBare = path.join(httpGitRoot, 'origin.git');
      const seedRepo = path.join(tmp, 'seed');
      const oldWorktree = path.join(tmp, 'old-tag-checkout');
      const oldWorktreeNoAuth = path.join(tmp, 'old-tag-no-auth');
      const fallbackAptDir = path.join(tmp, 'fallback-apt-sources.d');
      const runnerTemp = path.join(tmp, 'runner-temp');
      const runnerTempNoAuth = path.join(tmp, 'runner-temp-no-auth');
      fs.mkdirSync(originBare, { recursive: true });
      fs.mkdirSync(seedRepo, { recursive: true });
      fs.mkdirSync(fallbackAptDir, { recursive: true });
      fs.mkdirSync(runnerTemp, { recursive: true });
      fs.mkdirSync(runnerTempNoAuth, { recursive: true });

      git(originBare, ['init', '--bare']);
      git(originBare, ['config', 'http.uploadpack', 'true']);
      git(originBare, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
      git(originBare, ['config', 'uploadpack.allowReachableSHA1InWant', 'true']);
      git(seedRepo, ['init', '-b', 'main']);
      fs.writeFileSync(path.join(seedRepo, 'README.md'), 'historical tag tree\n', 'utf8');
      git(seedRepo, ['add', 'README.md']);
      git(seedRepo, ['commit', '-m', 'old tag commit']);
      const oldTagSha = git(seedRepo, ['rev-parse', 'HEAD']);
      git(seedRepo, ['tag', 'v0.1.0']);

      fs.mkdirSync(path.join(seedRepo, 'tools', 'ci'), { recursive: true });
      fs.mkdirSync(path.join(seedRepo, 'core', 'foundation'), { recursive: true });
      fs.copyFileSync(scriptPath, path.join(seedRepo, 'tools', 'ci', 'clean-microsoft-apt-sources.mjs'));
      const foundation = ['cli', 'config', 'logger', 'redact-json'].map(f => `core/foundation/${f}.mjs`);
      for (const f of foundation) fs.copyFileSync(path.join(REPO, f), path.join(seedRepo, f));
      git(seedRepo, ['add', 'tools/ci/clean-microsoft-apt-sources.mjs', ...foundation]);
      git(seedRepo, ['commit', '-m', 'workflow revision with cleanup script']);
      const workflowSha = git(seedRepo, ['rev-parse', 'HEAD']);
      git(seedRepo, ['remote', 'add', 'origin', originBare]);
      git(seedRepo, ['push', 'origin', 'main', 'v0.1.0']);

      // 长 token（base64 > 76 字符）同步覆盖 base64 | tr -d '\n' 换行剥离逻辑
      const testGhToken = `test-auth-token-${'x'.repeat(64)}`;
      const gitServer = await startAuthGitHttpServer(httpGitRoot, testGhToken);
      try {
        const remoteHttpUrl = `${gitServer.baseUrl}/origin.git`;
        git(tmp, ['clone', '--depth=1', '--branch', 'v0.1.0', `file://${originBare}`, oldWorktree]);
        git(oldWorktree, ['remote', 'set-url', 'origin', remoteHttpUrl]);
        git(tmp, ['clone', '--depth=1', '--branch', 'v0.1.0', `file://${originBare}`, oldWorktreeNoAuth]);
        git(oldWorktreeNoAuth, ['remote', 'set-url', 'origin', remoteHttpUrl]);
        assert.equal(fs.existsSync(path.join(oldWorktree, scriptRel)), false, '旧 tag 检出目录不应含新清理脚本');

        const pwLog = path.join(tmp, 'pw-calls.log');
        const pwTokenLog = path.join(tmp, 'pw-token.log');
        const pwBin = path.join(oldWorktree, 'node_modules', '.bin', 'playwright-core');
        fs.mkdirSync(path.dirname(pwBin), { recursive: true });
        fs.writeFileSync(
          pwBin,
          `#!/usr/bin/env bash\necho "$*" >> "${pwLog}"\nprintf '%s' "\${GH_TOKEN:-}" > "${pwTokenLog}"\n`,
          { mode: 0o755 },
        );

        const fbPureMs = path.join(fallbackAptDir, 'microsoft.list');
        const fbMixed = path.join(fallbackAptDir, 'mixed.sources');
        fs.writeFileSync(fbPureMs, 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n', 'utf8');
        fs.writeFileSync(fbMixed, `${ubuntuStanza}\n\n${msStanza}\n`, 'utf8');

        // 3a-negative) 缺失 GH_TOKEN 访问鉴权远端必败（证明服务端严格校验 x-access-token 认证头）
        const noAuthRes = await runCommandAsync('bash', ['-c', renderPrepStep.run], {
          cwd: oldWorktreeNoAuth,
          env: {
            ...gitEnv,
            WORKFLOW_SHA: workflowSha,
            GH_TOKEN: '',
            GITHUB_SERVER_URL: gitServer.baseUrl,
            RUNNER_TEMP: runnerTempNoAuth,
          },
        });
        assert.notEqual(noAuthRes.status, 0, '缺失 GH_TOKEN 访问需鉴权远端时历史 tag 提取必须失败');
        gitServer.seenAuthHeaders.length = 0;

        // 3a) 持非空 GH_TOKEN 跑独立前置提取步骤：真实经 HTTP 校验 x-access-token:${GH_TOKEN} Basic 认证头并提取文件到 $RUNNER_TEMP
        const prepRes = await runCommandAsync('bash', ['-c', renderPrepStep.run], {
          cwd: oldWorktree,
          env: {
            ...gitEnv,
            WORKFLOW_SHA: workflowSha,
            GH_TOKEN: testGhToken,
            GITHUB_SERVER_URL: gitServer.baseUrl,
            RUNNER_TEMP: runnerTemp,
          },
        });
        assert.equal(prepRes.status, 0, `历史 tag 鉴权提取前置步骤实跑应退出 0，stderr=${prepRes.stderr}`);
        assert.ok(gitServer.seenAuthHeaders.length >= 1, '非空 GH_TOKEN 分支必须实际向远端发送 HTTP 请求');
        for (const header of gitServer.seenAuthHeaders) {
          assert.equal(
            header,
            `basic ${gitServer.expectedB64}`,
            'git fetch 必须实际传递 AUTHORIZATION: basic <base64(x-access-token:GH_TOKEN)> 认证头',
          );
        }
        assert.ok(fs.existsSync(path.join(runnerTemp, 'beiming-apt-clean', 'tools', 'ci', 'clean-microsoft-apt-sources.mjs')), '前置提取步骤应落盘清理脚本到 $RUNNER_TEMP');
        assert.ok(fs.existsSync(path.join(runnerTemp, 'beiming-apt-clean', 'core', 'foundation', 'cli.mjs')), '前置提取步骤应落盘 cli.mjs 底座到 $RUNNER_TEMP');
        assert.equal(fs.existsSync(pwLog), false, '前置提取步骤不得执行 playwright-core');

        // 3c) 无 GH_TOKEN（空串）访问公开匿名远端：覆盖 ci.yml else 分支的匿名回退拉取并成功执行清理脚本
        const anonServer = await startAuthGitHttpServer(httpGitRoot, null, true);
        try {
          const oldWorktreeAnon = path.join(tmp, 'old-tag-anon');
          const runnerTempAnon = path.join(tmp, 'runner-temp-anon');
          const fallbackAptDirAnon = path.join(tmp, 'fallback-apt-anon.d');
          fs.mkdirSync(runnerTempAnon, { recursive: true });
          fs.mkdirSync(fallbackAptDirAnon, { recursive: true });
          git(tmp, ['clone', '--depth=1', '--branch', 'v0.1.0', `file://${originBare}`, oldWorktreeAnon]);
          git(oldWorktreeAnon, ['remote', 'set-url', 'origin', `${anonServer.baseUrl}/origin.git`]);
          const anonPrepRes = await runCommandAsync('bash', ['-c', renderPrepStep.run], {
            cwd: oldWorktreeAnon,
            env: {
              ...gitEnv,
              WORKFLOW_SHA: workflowSha,
              GH_TOKEN: '',
              GITHUB_SERVER_URL: anonServer.baseUrl,
              RUNNER_TEMP: runnerTempAnon,
            },
          });
          assert.equal(anonPrepRes.status, 0, `无 GH_TOKEN 匿名公开远端回退拉取实跑应退出 0，stderr=${anonPrepRes.stderr}`);
          assert.ok(anonServer.seenAuthHeaders.length >= 1, '无 GH_TOKEN 匿名分支必须实际向远端发送 HTTP 请求');
          for (const header of anonServer.seenAuthHeaders) {
            assert.equal(header, '', '匿名回退分支不得发送任何 AUTHORIZATION 认证头');
          }
          assert.ok(fs.existsSync(path.join(runnerTempAnon, 'beiming-apt-clean', 'tools', 'ci', 'clean-microsoft-apt-sources.mjs')), '匿名回退应落盘清理脚本到 $RUNNER_TEMP');
          assert.ok(fs.existsSync(path.join(runnerTempAnon, 'beiming-apt-clean', 'core', 'foundation', 'cli.mjs')), '匿名回退应落盘 cli.mjs 底座到 $RUNNER_TEMP');
          const anonPwLog = path.join(tmp, 'pw-calls-anon.log');
          const anonPwTokenLog = path.join(tmp, 'pw-token-anon.log');
          const anonPwBin = path.join(oldWorktreeAnon, 'node_modules', '.bin', 'playwright-core');
          fs.mkdirSync(path.dirname(anonPwBin), { recursive: true });
          fs.writeFileSync(anonPwBin, `#!/usr/bin/env bash\necho "$*" >> "${anonPwLog}"\nprintf '%s' "\${GH_TOKEN:-}" > "${anonPwTokenLog}"\n`, { mode: 0o755 });
          const anonFbPureMs = path.join(fallbackAptDirAnon, 'microsoft.list');
          const anonFbMixed = path.join(fallbackAptDirAnon, 'mixed.sources');
          fs.writeFileSync(anonFbPureMs, 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n', 'utf8');
          fs.writeFileSync(anonFbMixed, `${ubuntuStanza}\n\n${msStanza}\n`, 'utf8');
          const anonCleanEnv = { ...gitEnv, RUNNER_TEMP: runnerTempAnon, TEST_APT_DIR: fallbackAptDirAnon };
          delete anonCleanEnv.GH_TOKEN;
          delete anonCleanEnv.WORKFLOW_SHA;
          const anonFbRes = spawnSync('bash', ['-c', renderPwStep.run.replaceAll('--sudo', '--dir "$TEST_APT_DIR"')], {
            cwd: oldWorktreeAnon,
            env: anonCleanEnv,
            encoding: 'utf8',
          });
          assert.equal(anonFbRes.status, 0, `匿名回退清理与 Playwright 步骤实跑应退出 0，stderr=${anonFbRes.stderr}`);
          assert.equal(fs.existsSync(anonFbPureMs), false, '匿名回退清理应删除纯微软 .list');
          assert.equal(fs.readFileSync(anonFbMixed, 'utf8'), `${ubuntuStanza}\n`, '匿名回退清理应保留 Ubuntu stanza 并删微软 stanza');
          assert.equal(fs.readFileSync(anonPwLog, 'utf8').trim(), 'install --with-deps chromium-headless-shell', '匿名回退清理完成后应继续执行 playwright-core install');
          assert.equal(fs.readFileSync(anonPwTokenLog, 'utf8'), '', '匿名回退执行 Playwright 依赖安装时环境中不得存在 GH_TOKEN');
          assert.equal(fs.existsSync(path.join(runnerTempAnon, 'beiming-apt-clean')), false, '匿名回退清理完成后应删除 $RUNNER_TEMP 中的临时提取目录');
          assert.equal(git(oldWorktreeAnon, ['rev-parse', 'HEAD']), oldTagSha, '匿名回退拉取不得改写被测工作树 HEAD');
          assert.equal(fs.existsSync(path.join(oldWorktreeAnon, scriptRel)), false, '匿名回退不得把脚本落进被测工作树');
        } finally {
          await anonServer.close();
        }
        // 3b) 再在零 GH_TOKEN 环境下跑清理与 Playwright 步骤
        const cleanEnv = { ...gitEnv, RUNNER_TEMP: runnerTemp, TEST_APT_DIR: fallbackAptDir };
        delete cleanEnv.GH_TOKEN;
        delete cleanEnv.WORKFLOW_SHA;
        const simulatedStepRun = renderPwStep.run.replaceAll('--sudo', '--dir "$TEST_APT_DIR"');
        const fbRes = spawnSync('bash', ['-c', simulatedStepRun], {
          cwd: oldWorktree,
          env: cleanEnv,
          encoding: 'utf8',
        });
        assert.equal(fbRes.status, 0, `历史 tag 回退执行步骤实跑应退出 0，stderr=${fbRes.stderr}`);
        assert.equal(fs.existsSync(fbPureMs), false, '历史 tag 回退路径应删除纯微软 .list');
        assert.equal(fs.readFileSync(fbMixed, 'utf8'), `${ubuntuStanza}\n`, '历史 tag 回退路径应保留 Ubuntu stanza 并删微软 stanza');
        assert.equal(fs.readFileSync(pwLog, 'utf8').trim(), 'install --with-deps chromium-headless-shell', '清理完成后应继续执行 playwright-core install');
        assert.equal(fs.readFileSync(pwTokenLog, 'utf8'), '', '执行 Playwright 依赖安装时环境中不得存在 GH_TOKEN');
        assert.equal(fs.existsSync(path.join(runnerTemp, 'beiming-apt-clean')), false, '回退清理完成后应删除 $RUNNER_TEMP 中的临时提取目录');
        assert.equal(git(oldWorktree, ['rev-parse', 'HEAD']), oldTagSha, '历史 tag 回退拉取不得改写被测工作树 HEAD');
        assert.equal(fs.existsSync(path.join(oldWorktree, scriptRel)), false, '历史 tag 回退不得把脚本落进被测工作树');
      } finally {
        await gitServer.close();
      }
    }
  } finally {
    if (canTestPosixPerms && fs.existsSync(roAptDir)) fs.chmodSync(roAptDir, 0o755);
    if (canTestPosixPerms && fs.existsSync(unreadablePath)) fs.chmodSync(unreadablePath, 0o644);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('clean-microsoft-apt-sources：非 --sudo 清理混合源时 fchownSync 返回 EPERM/EACCES 必须抛错回滚并保持原文件完好', () => {
  if (process.platform === 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-apt-chown-rollback-'));
  const originalContent = [
    'deb http://archive.ubuntu.com/ubuntu noble main',
    'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main',
    '',
  ].join('\n');
  try {
    // 1) 确定性 stub 覆盖 EPERM、EACCES 与 EINVAL（不依赖 root/非 root 运行身份）
    for (const errCode of ['EPERM', 'EACCES', 'EINVAL']) {
      const aptDir = path.join(tmp, `dir-${errCode.toLowerCase()}`);
      fs.mkdirSync(aptDir, { recursive: true });
      const mixedPath = path.join(aptDir, 'mixed-foreign-owner.list');
      fs.writeFileSync(mixedPath, originalContent, { encoding: 'utf8', mode: 0o640 });
      fs.chmodSync(mixedPath, 0o640);
      const beforeStat = fs.statSync(mixedPath);
      const foreignUid = beforeStat.uid + 1;
      const foreignGid = beforeStat.gid + 1;
      let fstatCalls = 0;
      const chownCalls = [];
      const fsOps = {
        ...fs,
        fstatSync(fd) {
          const st = fs.fstatSync(fd);
          fstatCalls += 1;
          if (fstatCalls === 1) {
            return {
              isFile: () => st.isFile(),
              isSymbolicLink: () => st.isSymbolicLink(),
              mode: st.mode,
              uid: foreignUid,
              gid: foreignGid,
            };
          }
          return st;
        },
        fchownSync(_fd, uid, gid) {
          chownCalls.push({ uid, gid });
          const err = new Error(`simulated fchownSync ${errCode}`);
          err.code = errCode;
          throw err;
        },
      };

      assert.throws(
        () => cleanMicrosoftAptSources({
          dir: aptDir,
          useSudo: false,
          log: () => {},
          warn: () => {},
          fsOps,
        }),
        err => err?.code === errCode,
        `非 --sudo 属主恢复 fchownSync 返回 ${errCode} 时必须抛出错误而非静默篡改属主`,
      );
      assert.deepEqual(
        chownCalls,
        [{ uid: foreignUid, gid: foreignGid }],
        `${errCode} 用例应以原文件属主 (${foreignUid}:${foreignGid}) 调用 fchownSync`,
      );
      assert.deepEqual(
        fs.readdirSync(aptDir),
        ['mixed-foreign-owner.list'],
        `${errCode} 失败回滚后不得残留临时文件 tmpPath`,
      );
      assert.equal(
        fs.readFileSync(mixedPath, 'utf8'),
        originalContent,
        `${errCode} 失败回滚后原文件内容必须字节级完好`,
      );
      const afterStat = fs.statSync(mixedPath);
      assert.equal(afterStat.mode & 0o7777, 0o640, `${errCode} 失败回滚后原文件权限必须保持 0640 不变`);
      assert.equal(afterStat.ino, beforeStat.ino, `${errCode} 失败回滚后原文件 inode 不得被 rename 替换`);
    }

    // 2) 非 root POSIX 下额外验证真实内核 fs.fchownSync 触发 EPERM 同样回滚不改原文件
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const realDir = path.join(tmp, 'dir-real-eperm');
      fs.mkdirSync(realDir, { recursive: true });
      const mixedPath = path.join(realDir, 'mixed-root-owned.list');
      fs.writeFileSync(mixedPath, originalContent, { encoding: 'utf8', mode: 0o640 });
      fs.chmodSync(mixedPath, 0o640);
      const beforeStat = fs.statSync(mixedPath);
      let fstatCalls = 0;
      const fsOps = {
        ...fs,
        fstatSync(fd) {
          const st = fs.fstatSync(fd);
          fstatCalls += 1;
          if (fstatCalls === 1) {
            return {
              isFile: () => st.isFile(),
              isSymbolicLink: () => st.isSymbolicLink(),
              mode: st.mode,
              uid: 0,
              gid: 0,
            };
          }
          return st;
        },
      };

      assert.throws(
        () => cleanMicrosoftAptSources({
          dir: realDir,
          useSudo: false,
          log: () => {},
          warn: () => {},
          fsOps,
        }),
        err => err?.code === 'EPERM' || err?.code === 'EINVAL',
        '非 root 下真实 fs.fchownSync(fd, 0, 0) 必须被内核拒绝（EPERM/EINVAL）并抛错回滚',
      );
      assert.deepEqual(fs.readdirSync(realDir), ['mixed-root-owned.list'], '真实 EPERM 回滚后不得残留临时文件');
      assert.equal(fs.readFileSync(mixedPath, 'utf8'), originalContent, '真实 EPERM 回滚后原文件内容必须完好');
      const afterStat = fs.statSync(mixedPath);
      assert.equal(afterStat.mode & 0o7777, 0o640, '真实 EPERM 回滚后原文件权限必须保持 0640');
      assert.equal(afterStat.ino, beforeStat.ino, '真实 EPERM 回滚后原文件 inode 不得被替换');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('clean-microsoft-apt-sources：POSIX 打开活跃源必须启用 O_NOFOLLOW 与 O_NONBLOCK（独立断言打开标志）', () => {
  if (process.platform === 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-apt-nofollow-'));
  try {
    const filePath = path.join(tmp, 'plain.list');
    fs.writeFileSync(filePath, 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n', 'utf8');
    const flags = [];
    const loaded = readActiveSourceFile(filePath, {
      fsOps: { openSync: (p, f, m) => { flags.push(f); return fs.openSync(p, f, m); } },
    });
    assert.ok(loaded, '普通文件应可读');
    assert.equal(flags.length, 1, '应只打开一次');
    assert.notEqual(flags[0] & fs.constants.O_NOFOLLOW, 0, '打开标志必须含 O_NOFOLLOW');
    assert.notEqual(flags[0] & fs.constants.O_NONBLOCK, 0, '打开标志必须含 O_NONBLOCK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('clean-microsoft-apt-sources：--sudo 特权读后目标被换成符号链接或别的 inode 时必须丢弃（Fail-Closed）', () => {
  if (process.platform === 'win32' || typeof process.getuid !== 'function' || process.getuid() === 0) return;
  const body = 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n';
  for (const scenario of ['symlink', 'inode']) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `beiming-apt-reval-${scenario}-`));
    const dir = path.join(tmp, 'sources.list.d');
    const target = path.join(dir, 'swap.list');
    const secret = path.join(tmp, 'secret.txt');
    const replacement = path.join(dir, 'other.list');
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(secret, 'SECRET\n', 'utf8');
      fs.writeFileSync(target, body, 'utf8');
      fs.chmodSync(target, 0o000);
      if (scenario === 'inode') fs.writeFileSync(replacement, body, 'utf8');
      const execFile = (cmd, args) => {
        if (cmd !== 'sudo' || args[0] !== 'cat') throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
        if (scenario === 'symlink') {
          fs.unlinkSync(target);
          fs.symlinkSync(secret, target);
        } else {
          fs.renameSync(replacement, target);
        }
        return body;
      };
      const loaded = readActiveSourceFile(target, { useSudo: true, execFile, warn: () => {} });
      assert.equal(loaded, null, `${scenario}：特权读后目标被替换时必须 Fail-Closed 返回 null`);
    } finally {
      try { fs.chmodSync(target, 0o644); } catch { /* 已被替换或删除 */ }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('ci.yml：push main 零 paths 过滤；env-smoke 汇总门名不变，无 continue-on-error / 重试 / 放宽超时', () => {
  const parsed = parseYaml(read('.github/workflows/ci.yml'), { strict: true, uniqueKeys: true });

  // 1) push: main 绝不允许加 paths / paths-ignore
  assert.deepEqual(parsed.on.push, { branches: ['main'] }, 'on.push 只能限 branches: [main]，严禁添加 paths / paths-ignore');
  assert.equal(parsed.on.push.paths, undefined);
  assert.equal(parsed.on.push['paths-ignore'], undefined);

  // 2) env-smoke 汇总门名、超时与无 continue-on-error / 重试契约不变
  const matrixJob = parsed.jobs['env-smoke-matrix'];
  const gateJob = parsed.jobs['env-smoke'];
  assert.equal(gateJob.name, 'env-smoke', '分支保护必需检查名 env-smoke 必须保持不变');
  assert.equal(matrixJob['timeout-minutes'], 30, 'env-smoke-matrix 超时上限保持 30 分钟不放宽');
  assert.equal(gateJob['timeout-minutes'], 5, 'env-smoke 汇总门超时上限保持 5 分钟不放宽');
  assert.equal(matrixJob['continue-on-error'], undefined, 'env-smoke-matrix 禁止 continue-on-error');
  assert.equal(gateJob['continue-on-error'], undefined, 'env-smoke 汇总门禁止 continue-on-error');
  for (const s of [...matrixJob.steps, ...gateJob.steps]) {
    assert.equal(s['continue-on-error'], undefined, `步骤 ${s.name ?? s.uses} 禁止 continue-on-error`);
    assert.doesNotMatch(String(s.uses ?? ''), /retry/i, `步骤 ${s.name ?? s.uses} 禁止引入重试 action`);
  }
});

test('流水线不测 macOS：全部流程里只有 release.yml 编 macOS 版渲染程序那一路用 GitHub 的 macOS 机器；发版手册与自动生成的发版合并请求都写着由维护者在自己的 Mac 上测', () => {
  // 每用到一次记一条：runs-on 和矩阵里的任何 macos 字样；其余地方只认托管镜像名（由脚本算出来再传给 runs-on 也算）
  const macosUses = (file, text) => Object.entries(parseYaml(text, { strict: true, uniqueKeys: true }).jobs)
    .flatMap(([name, { 'runs-on': runsOn, strategy, ...rest }]) => [
      ...JSON.stringify([runsOn, strategy]).matchAll(/macos[\w.-]*/gi),
      ...JSON.stringify(rest).matchAll(/macos-(?:\d|latest)[\w.-]*/gi),
    ].map(([label]) => `${file} 的 ${name} 用 ${label}`));
  const uses = fs.readdirSync(path.join(REPO, '.github/workflows')).filter(f => /\.ya?ml$/.test(f)).flatMap(f => macosUses(f, read(`.github/workflows/${f}`)));
  assert.deepEqual(uses, ['release.yml 的 build-r3d 用 macos-26'],
    `流水线里用到 macOS 机器的地方变了，现在是：${uses.join('；') || '无'}。不要往流水线里加 GitHub 的 macOS 机器：它常排不上队，会把发版卡住。macOS 由维护者发版前在自己的 Mac 上测，要加测的内容写进 tools/smoke-packed-packages.mjs（docs/RELEASING.md 步骤 1）`);

  // 守卫自己要会报错：矩阵里加一路、由脚本算出 macOS 镜像名、在准用的那个任务里再加一路，都得认出来
  for (const [file, from, to, want] of [
    ['ci.yml', 'os: [ubuntu-24.04, windows-2025]', 'os: [ubuntu-24.04, macos-26, windows-2025]', ['ci.yml 的 env-smoke-matrix 用 macos-26']],
    ['ci.yml', `windows_runs_on='["windows-2025"]'`, `windows_runs_on='["macos-latest"]'`, ['ci.yml 的 filter 用 macos-latest']],
    ['release.yml', '          - platform: linux-x64\n', `          - platform: darwin-x64\n            runs_on: '["macos-15"]'\n          - platform: linux-x64\n`, ['release.yml 的 build-r3d 用 macos-26', 'release.yml 的 build-r3d 用 macos-15']],
  ]) {
    const text = read(`.github/workflows/${file}`), changed = text.replace(from, to);
    assert.notEqual(changed, text, `${file} 里找不到「${from}」，这条自检要跟着改`);
    assert.deepEqual(macosUses(file, changed), want);
  }

  // 流水线不测，就靠这一步：两处都要写明跑什么、结果写哪、发布前怎么核对发的就是测过的
  const manual = read('docs/RELEASING.md');
  for (const [where, text] of [
    ['release.yml 生成的发版合并请求正文', jobsOf(read('.github/workflows/release.yml'))['prepare-pr']],
    ['docs/RELEASING.md 步骤 1、2', manual.slice(manual.indexOf('### 步骤 1'), manual.indexOf('### 各作业在三种模式下的执行矩阵'))],
  ]) {
    for (const need of ['npm ci', 'node tools/smoke-packed-packages.mjs --install', 'Mac 实测', 'git diff --stat <实测的提交号> origin/main']) {
      assert.ok(text.includes(need), `${where}要写明「${need}」：流水线不测 macOS，这一步只能靠维护者照着做`);
    }
  }
});

test('pages.yml：GitHub Pages 构建与部署契约（最小权限、无 paths 过滤、并发不取消、40 位 SHA 钉死、产物非空断言与负向变异）', () => {
  const parsed = parseYaml(read('.github/workflows/pages.yml'), { strict: true, uniqueKeys: true });
  const assertPagesContract = (doc) => {
    // 1) 触发器：push main（无 paths/paths-ignore）+ workflow_dispatch
    assert.deepEqual(doc.on?.push, { branches: ['main'] }, 'pages.yml on.push 只能限 branches: [main]，禁止添加 paths / paths-ignore');
    assert.equal(doc.on?.push?.paths, undefined);
    assert.equal(doc.on?.push?.['paths-ignore'], undefined);
    assert.ok('workflow_dispatch' in (doc.on ?? {}), 'pages.yml 必须支持 workflow_dispatch');

    // 2) 顶层最小权限 + 并发防中断
    assert.deepEqual(doc.permissions, {}, 'pages.yml 顶层必须声明 permissions: {}');
    assert.equal(doc.concurrency?.group, 'pages', 'pages.yml 并发组必须为 pages');
    assert.equal(doc.concurrency?.['cancel-in-progress'], false, 'pages.yml 并发必须 cancel-in-progress: false');

    // 3) build job 契约
    const build = doc.jobs?.build;
    assert.ok(build, 'pages.yml 缺少 build job');
    assert.equal(build['runs-on'], 'ubuntu-24.04');
    assert.ok(Number.isInteger(build['timeout-minutes']) && build['timeout-minutes'] > 0 && build['timeout-minutes'] <= 15, 'build 必须设合理 timeout-minutes');
    assert.deepEqual(build.permissions, { contents: 'read' }, 'build job 权限仅允许 contents: read');
    const buildSteps = build.steps ?? [];
    const buildRun = buildSteps.find(s => typeof s.run === 'string' && s.run.includes('tools/build-pages.mjs'));
    assert.ok(buildRun, 'build 必须执行 node tools/build-pages.mjs --out _site');
    assert.match(buildRun.run, /node tools\/build-pages\.mjs --out _site\b/);
    for (const reqFile of ['_site/index.html', '_site/data/showcase.json', '_site/data/docs.json']) {
      assert.ok(buildRun.run.includes(reqFile), `build 必须断言关键产物存在非空：${reqFile}`);
    }
    const uploadStep = buildSteps.find(s => String(s.uses ?? '').startsWith('actions/upload-pages-artifact@'));
    assert.ok(uploadStep, 'build 必须调用 actions/upload-pages-artifact');
    assert.equal(uploadStep.with?.path, '_site', 'upload-pages-artifact path 必须为 _site');
    const usesConfigurePages = buildSteps.some(s => String(s.uses ?? '').startsWith('actions/configure-pages@'));
    assert.equal(usesConfigurePages && !build.permissions?.pages, false, 'build 仅具 contents: read（无 pages 权限）时禁止调用未使用的 actions/configure-pages（必返 HTTP 403）');

    // 4) deploy job 契约
    const deploy = doc.jobs?.deploy;
    assert.ok(deploy, 'pages.yml 缺少 deploy job');
    assert.equal(deploy.needs, 'build', 'deploy 必须依赖 build');
    assert.ok(Number.isInteger(deploy['timeout-minutes']) && deploy['timeout-minutes'] > 0 && deploy['timeout-minutes'] <= 15, 'deploy 必须设合理 timeout-minutes');
    assert.deepEqual(deploy.permissions, { pages: 'write', 'id-token': 'write' }, 'deploy job 权限仅允许 pages: write + id-token: write');
    assert.equal(deploy.environment?.name, 'github-pages');
    assert.equal(deploy.environment?.url, '${{ steps.deployment.outputs.page_url }}');
    const deployStep = (deploy.steps ?? []).find(s => String(s.uses ?? '').startsWith('actions/deploy-pages@'));
    assert.ok(deployStep && deployStep.id === 'deployment', 'deploy 必须使用 id: deployment 调用 actions/deploy-pages');

    // 5) 所有第三方 action 40 位 SHA 钉死 + 禁止 continue-on-error
    for (const job of [build, deploy]) {
      assert.equal(job['continue-on-error'], undefined);
      for (const s of job.steps ?? []) {
        assert.equal(s['continue-on-error'], undefined);
        if (s.uses) assert.match(String(s.uses), /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `action 未钉死 40 位 SHA：${s.uses}`);
      }
    }
  };
  assertPagesContract(parsed);

  // 负向变异：放宽权限、加 paths 过滤、开启 cancel-in-progress、删超时、取消 SHA 钉死、删产物断言均必红
  const mutations = [
    ['顶层放宽写权限', d => { d.permissions = { contents: 'write' }; }],
    ['push main 加 paths 过滤', d => { d.on.push.paths = ['site/**']; }],
    ['concurrency 开启 cancel-in-progress', d => { d.concurrency['cancel-in-progress'] = true; }],
    ['build 删除 timeout-minutes', d => { delete d.jobs.build['timeout-minutes']; }],
    ['deploy 取消 SHA 钉死', d => { d.jobs.deploy.steps[0].uses = 'actions/deploy-pages@v5'; }],
    ['build 删掉 _site/data/docs.json 断言', d => {
      const s = d.jobs.build.steps.find(x => x.run?.includes('tools/build-pages.mjs'));
      s.run = s.run.replace('_site/data/docs.json', '');
    }],
    ['build 无 pages 权限却调用 actions/configure-pages（必 403）', d => {
      d.jobs.build.steps.push({ uses: 'actions/configure-pages@45bfe0192ca1faeb007ade9deae92b16b8254a0d' });
    }],
  ];
  for (const [label, fn] of mutations) {
    const copy = structuredClone(parsed);
    fn(copy);
    assert.throws(() => assertPagesContract(copy), assert.AssertionError, `负向变异未拦截：${label}`);
  }
});
