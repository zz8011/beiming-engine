// 北冥仓库 · Antigravity Stop 机械硬门禁单测（node --test tests/agent-layer/stop-gate.test.mjs）
// 测 .agents/hooks.json 结构与 .agents/stop-gate.py 的 6 重防误伤硬护栏：严格触发条件、只读/熔断/无脏改动豁免、秒级快检与 20s 强杀、2 轮硬封顶、Same-SAW 同错指纹熔断、全路径 fail-open。
// 全部在系统临时目录里建一次性 git 仓库跑离线子进程测试，结束时清理，不碰真实仓库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolvePython } from '../../core/foundation/python.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOKS_JSON = path.join(ROOT, '.agents', 'hooks.json');
const STOP_GATE = path.join(ROOT, '.agents', 'stop-gate.py');
const PY = await resolvePython({ root: ROOT });
const MOCK_CHECK = ['tools', 'pre-push-check.mjs'].join('/');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-stop-gate-'));
const cleanup = () => fs.rmSync(TMP, { recursive: true, force: true });
test.after(cleanup);
process.once('exit', cleanup);

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};

let seq = 0;

function git(dir, args) {
  const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'init.defaultBranch=main', ...args], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...GIT_ENV },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
  return r.stdout.trim();
}

function makeTempRepo({ files = {}, dirty = {}, branch = null, dirTag = '' } = {}) {
  const dir = path.join(TMP, `repo-${++seq}${dirTag ? `-${dirTag}` : ''}`);
  fs.mkdirSync(dir, { recursive: true });
  const writeRel = (rel, content) => {
    const f = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
  };
  writeRel('README.md', '# fixture\n');
  for (const [rel, content] of Object.entries(files)) writeRel(rel, content);
  git(dir, ['init', '-q']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'init']);
  if (branch) git(dir, ['checkout', '-q', '-b', branch]);
  for (const [rel, content] of Object.entries(dirty)) writeRel(rel, content);
  const gitDir = path.resolve(dir, git(dir, ['rev-parse', '--git-dir']));
  return { dir, gitDir };
}

function runGate(cwd, payload, { env = {}, timeout = 35000 } = {}) {
  assert.ok(PY?.ok, `找不到可用 Python 解释器：${PY?.error ?? ''}`);
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const cleanEnv = { ...process.env };
  delete cleanEnv.ORCA_READ_ONLY;
  const r = spawnSync(PY.cmd, [...(PY.args ?? []), STOP_GATE], {
    cwd,
    input,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    env: { ...cleanEnv, ...env },
  });
  assert.equal(r.error, undefined, `stop-gate.py 执行出错：${r.error?.message}`);
  assert.equal(r.status, 0, `stop-gate.py 必须始终 exit 0，实际 ${r.status}，stderr=${r.stderr}`);
  const lines = r.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, `stdout 必须是单行 JSON，实际：${JSON.stringify(r.stdout)}`);
  return { out: JSON.parse(lines[0]), rawStdout: r.stdout, stderr: r.stderr };
}

function runGateAsync(cwd, payload, { env = {}, timeout = 35000 } = {}) {
  assert.ok(PY?.ok, `找不到可用 Python 解释器：${PY?.error ?? ''}`);
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const cleanEnv = { ...process.env };
  delete cleanEnv.ORCA_READ_ONLY;
  return new Promise((resolve, reject) => {
    const child = spawn(PY.cmd, [...(PY.args ?? []), STOP_GATE], {
      cwd,
      windowsHide: true,
      env: { ...cleanEnv, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`stop-gate.py 超时（>${timeout}ms）`));
    }, timeout);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      assert.equal(code, 0, `stop-gate.py 必须始终 exit 0，实际 ${code}，stderr=${stderr}`);
      const lines = stdout.trim().split(/\r?\n/);
      assert.equal(lines.length, 1, `stdout 必须是单行 JSON，实际：${JSON.stringify(stdout)}`);
      resolve({ out: JSON.parse(lines[0]), rawStdout: stdout, stderr });
    });
    child.stdin.end(input);
  });
}

function isZombie(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rparen = stat.lastIndexOf(')');
    if (rparen >= 0) {
      const state = stat.slice(rparen + 2).trim()[0];
      return state === 'Z' || state === 'X';
    }
  } catch { /* non-Linux or already reaped */ }
  if (process.platform !== 'win32') {
    const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', windowsHide: true });
    if (ps.status === 0) {
      const st = ps.stdout.trim();
      return !st || st.startsWith('Z');
    }
  }
  return false;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e.code === 'EPERM';
  }
  return !isZombie(pid);
}
test('静态契约：.agents/hooks.json 与 .agents/stop-gate.py 符合约定', () => {
  const hooks = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
  const stopList = hooks['beiming-stop-gate']?.Stop;
  assert.ok(Array.isArray(stopList) && stopList.length === 1);
  assert.deepEqual(stopList[0], {
    type: 'command',
    command: 'python3 ./stop-gate.py',
    timeout: 38,
  });

  const src = fs.readFileSync(STOP_GATE, 'utf8');
  assert.match(src, /^#!\/usr\/bin\/env python3\n/);
  assert.match(src, /from __future__ import annotations/);
  if (process.platform !== 'win32') {
    const mode = fs.statSync(STOP_GATE).mode;
    assert.ok((mode & 0o100) !== 0, 'stop-gate.py 必须具备可执行权限');
  }
});
// Hook Timeout Headroom：Stop hook 的 timeout 必须罩住门禁自己的全部有界等待；五项常量从 stop-gate.py 源码现读（等锁预算 + 快检超时 + 回收等待 + taskkill 上限 + 串行慢 Git 预算），余下留给解释器启动与输出一行 JSON。
function gateBudget() {
  const src = fs.readFileSync(STOP_GATE, 'utf8');
  const names = ['LOCK_WAIT_SECONDS', 'CHECK_TIMEOUT_SECONDS', 'REAP_TIMEOUT_SECONDS', 'TASKKILL_TIMEOUT_SECONDS', 'GIT_TIMEOUT_SECONDS'];
  const b = Object.fromEntries(names.map(name => [name, Number(new RegExp(`^${name} = (\\d+)\\r?$`, 'm').exec(src)?.[1])]));
  assert.ok(names.every(name => Number.isInteger(b[name])), `stop-gate.py 里找不到整数常量：${JSON.stringify(b)}`);
  b.hookTimeout = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'))['beiming-stop-gate'].Stop[0].timeout;
  return b;
}
test('Hook Timeout Headroom：Stop hook timeout 严格大于 Worst-Case Lock+Check+Git Budget Envelope，且不动锁 5s / 快检 20s 自身上限', () => {
  const b = gateBudget();
  const envelope = b.LOCK_WAIT_SECONDS + b.CHECK_TIMEOUT_SECONDS + b.REAP_TIMEOUT_SECONDS + b.TASKKILL_TIMEOUT_SECONDS + b.GIT_TIMEOUT_SECONDS;
  assert.deepEqual([b.LOCK_WAIT_SECONDS, b.CHECK_TIMEOUT_SECONDS], [5, 20], '余量只能靠 hook timeout 腾：等锁预算与快检超时自身上限不许动');
  assert.ok(Number.isInteger(b.hookTimeout) && b.hookTimeout > envelope, `hooks.json 的 Stop hook timeout=${b.hookTimeout}s 必须严格大于最坏情况包络 ${envelope}s（等锁 ${b.LOCK_WAIT_SECONDS} + 快检 ${b.CHECK_TIMEOUT_SECONDS} + 回收 ${b.REAP_TIMEOUT_SECONDS} + taskkill ${b.TASKKILL_TIMEOUT_SECONDS} + 串行 Git ${b.GIT_TIMEOUT_SECONDS}）`);
});

test('护栏 1：仅 NO_TOOL_CALL 且 fullyIdle===true 触发，其余全部放行', () => {
  const { dir } = makeTempRepo({
    files: { [MOCK_CHECK]: 'process.exit(4);\n' },
    dirty: { 'app.mjs': 'export const x = 1;\n' },
  });

  for (const terminationReason of ['ERROR', 'USER_CANCELED', 'MAX_TOKEN_BUDGET_EXCEEDED', 'MAX_INVOCATIONS', '']) {
    const { out } = runGate(dir, { terminationReason, fullyIdle: true, cwd: dir });
    assert.deepEqual(out, { decision: '' }, `terminationReason=${terminationReason} 应放行`);
  }
  for (const fullyIdle of [false, 'true', 1, null]) {
    const { out } = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle, cwd: dir });
    assert.deepEqual(out, { decision: '' }, `fullyIdle=${String(fullyIdle)} 应放行`);
  }
});

test('护栏 2：只读/熔断/无真实脏改动豁免均直接放行', () => {
  const failingCheck = 'process.stderr.write("should not run\\n"); process.exit(4);\n';
  // 2a) ORCA_READ_ONLY=1
  {
    const { dir } = makeTempRepo({
      files: { [MOCK_CHECK]: failingCheck },
      dirty: { 'app.mjs': 'export const x = 1;\n' },
    });
    const { out } = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }, { env: { ORCA_READ_ONLY: '1' } });
    assert.deepEqual(out, { decision: '' });
  }

  // 2b) readonly-review-profile.json（真文件放行；非匹配或 POSIX 符号链接不放行）
  {
    const { dir, gitDir } = makeTempRepo({
      files: { [MOCK_CHECK]: 'console.error("FAIL_CHECK"); process.exit(4);\n' },
      dirty: { 'app.mjs': 'export const x = 1;\n' },
    });
    const profilePath = path.join(gitDir, 'readonly-review-profile.json');
    fs.writeFileSync(profilePath, JSON.stringify({ mode: 'read_only_review', disable_user_hooks: true }));
    assert.deepEqual(runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }).out, { decision: '' });
    fs.writeFileSync(profilePath, JSON.stringify({ mode: 'read_only_review', disable_user_hooks: false }));
    const blocked = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, conversationId: 'prof-false' }).out;
    assert.equal(blocked.decision, 'continue');

    if (process.platform !== 'win32') {
      const target = path.join(TMP, `real-ro-${++seq}.json`);
      fs.writeFileSync(target, JSON.stringify({ mode: 'read_only_review', disable_user_hooks: true }));
      fs.unlinkSync(profilePath);
      fs.symlinkSync(target, profilePath);
      const symBlocked = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, conversationId: 'prof-sym' }).out;
      assert.equal(symBlocked.decision, 'continue', 'O_NOFOLLOW 必须拒绝符号链接 profile');
    }
  }
  // 2c) 分支名或目录名含只读评审标记
  for (const branch of ['feat/S-review-123', 'fix/s审-task', 'neon-review', 'blind-judge', 'pr-review-pool', 'blind-review']) {
    const { dir } = makeTempRepo({
      files: { [MOCK_CHECK]: failingCheck },
      dirty: { 'app.mjs': 'export const x = 1;\n' },
      branch,
    });
    assert.deepEqual(runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }).out, { decision: '' }, `branch=${branch}`);
  }
  {
    const { dir } = makeTempRepo({
      files: { [MOCK_CHECK]: failingCheck },
      dirty: { 'app.mjs': 'export const x = 1;\n' },
      dirTag: 'blind-judge',
    });
    assert.deepEqual(runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }).out, { decision: '' });
  }

  // 2d) worker-stoploss.json tripped=true
  {
    const { dir, gitDir } = makeTempRepo({
      files: { [MOCK_CHECK]: failingCheck },
      dirty: { 'app.mjs': 'export const x = 1;\n' },
    });
    fs.writeFileSync(path.join(gitDir, 'worker-stoploss.json'), JSON.stringify({ tripped: true }));
    assert.deepEqual(runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }).out, { decision: '' });
  }
  // 2e) 只有忽略的脏文件（.orca/, .factory/, .DS_Store, *.log, *.tmp, __pycache__/）
  {
    const { dir } = makeTempRepo({
      files: { [MOCK_CHECK]: failingCheck },
      dirty: {
        '.orca/DEAD_ENDS.md': 'x\n',
        '.factory/state.json': '{}\n',
        '.DS_Store': 'bin',
        'debug.log': 'log\n',
        'nested/scratch.tmp': 'tmp\n',
        'tools/__pycache__/x.cpython-312.pyc': 'pyc',
      },
    });
    assert.deepEqual(runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }).out, { decision: '' });
  }
});
test('护栏 3：快检通过清状态放行；缺脚本放行；失败拦停含命令/rc/尾 25 行；支持从 .agents 目录拉起', () => {
  // 3a) 缺 tools/pre-push-check.mjs -> 放行
  {
    const { dir } = makeTempRepo({ dirty: { 'app.mjs': 'export const x = 1;\n' } });
    assert.deepEqual(runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }).out, { decision: '' });
  }
  // 3b) 失败输出 40 行 -> reason 仅带尾 25 行、rc、命令，再通过时清状态
  {
    const { dir, gitDir } = makeTempRepo({
      files: {
        [MOCK_CHECK]: [
          'const mode = process.env.TEST_CHECK_MODE;',
          'if (mode === "pass") { console.log("ALL_OK"); process.exit(0); }',
          'for (let i = 1; i <= 40; i++) console.log(`ERR_LINE_${i}`);',
          'process.exit(4);',
        ].join('\n'),
      },
      dirty: { 'app.mjs': 'export const x = 1;\n' },
    });
    const agentsDir = path.join(dir, '.agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    // 从 .agents/ 子目录（不传 payload.cwd）拉起，验证 git toplevel 定位
    const failRes = runGate(agentsDir, {
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      conversationId: 'conv-pass-clear',
      executionNum: 0,
    }, { env: { TEST_CHECK_MODE: 'fail' } });
    assert.equal(failRes.out.decision, 'continue');
    assert.match(failRes.out.reason, /^\[beiming-stop-gate 1\/2\]/);
    assert.match(failRes.out.reason, /node tools\/pre-push-check\.mjs/);
    assert.match(failRes.out.reason, /rc=4/);
    assert.match(failRes.out.reason, /ERR_LINE_16\b/);
    assert.match(failRes.out.reason, /ERR_LINE_40\b/);
    assert.doesNotMatch(failRes.out.reason, /ERR_LINE_15\b/);

    const statePath = path.join(gitDir, 'agy-stop-gate-state.json');
    assert.equal(fs.existsSync(statePath), true);

    const passRes = runGate(agentsDir, {
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      conversationId: 'conv-pass-clear',
      executionNum: 1,
    }, { env: { TEST_CHECK_MODE: 'pass' } });
    assert.deepEqual(passRes.out, { decision: '' });
    assert.equal(fs.existsSync(statePath), false, '快检通过必须清理状态文件');
  }
});
test('护栏 4：2 轮硬封顶不依赖 continuationActive；executionNum=2 放行；按 conversationId 隔离且 6h 过期', () => {
  const { dir, gitDir } = makeTempRepo({
    files: {
      [MOCK_CHECK]: [
        'const tag = process.env.ERR_TAG || "A";',
        'console.error(`CHECK_FAIL_${tag}`);',
        'process.exit(4);',
      ].join('\n'),
    },
    dirty: { 'app.mjs': 'export const x = 1;\n' },
  });
  const statePath = path.join(gitDir, 'agy-stop-gate-state.json');
  // 4a) continuationActive=false 但 executionNum=2 -> 立即清状态并放行
  fs.writeFileSync(statePath, JSON.stringify({ 'conv-exec2': { count: 1, last_fingerprint: 'abc', same_err_streak: 1, updated_at: Date.now() / 1000 } }));
  const exec2 = runGate(dir, {
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    continuationActive: false,
    executionNum: 2,
    conversationId: 'conv-exec2',
  });
  assert.deepEqual(exec2.out, { decision: '' });
  assert.equal(fs.existsSync(statePath), false);

  // 4b) executionNum 始终为 0、continuationActive=false，靠状态 count 2 轮封顶；不同错误避免触发同错熔断
  const r1 = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false, executionNum: 0, conversationId: 'conv-cap' }, { env: { ERR_TAG: 'FIRST' } });
  assert.equal(r1.out.decision, 'continue');
  assert.match(r1.out.reason, /^\[beiming-stop-gate 1\/2\]/);

  // 另一会话 conv-other 不受 conv-cap 影响
  const other = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false, executionNum: 0, conversationId: 'conv-other' }, { env: { ERR_TAG: 'OTHER' } });
  assert.equal(other.out.decision, 'continue');
  assert.match(other.out.reason, /^\[beiming-stop-gate 1\/2\]/);

  const r2 = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false, executionNum: 0, conversationId: 'conv-cap' }, { env: { ERR_TAG: 'SECOND' } });
  assert.equal(r2.out.decision, 'continue');
  assert.match(r2.out.reason, /^\[beiming-stop-gate 2\/2\]/);

  const r3 = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false, executionNum: 0, conversationId: 'conv-cap' }, { env: { ERR_TAG: 'THIRD' } });
  assert.deepEqual(r3.out, { decision: '' });
  const savedAfterCap = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal('conv-cap' in savedAfterCap, false, '达到上限必须清掉该会话状态');
  assert.equal('conv-other' in savedAfterCap, true, '其他会话状态不应误删');

  // 4c) 6 小时过期重置
  const sevenHoursAgo = (Date.now() / 1000) - (7 * 3600);
  fs.writeFileSync(statePath, JSON.stringify({
    'conv-ttl': { count: 2, last_fingerprint: 'old', same_err_streak: 1, updated_at: sevenHoursAgo },
  }));
  const afterTtl = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, conversationId: 'conv-ttl' }, { env: { ERR_TAG: 'FRESH' } });
  assert.equal(afterTtl.out.decision, 'continue');
  assert.match(afterTtl.out.reason, /^\[beiming-stop-gate 1\/2\]/);
});
test('护栏 5：Same-SAW 同错指纹连续 2 次放行并清理状态、stderr 输出 SAME_ERROR_BREAKER', () => {
  const { dir, gitDir } = makeTempRepo({
    files: {
      [MOCK_CHECK]: [
        'const run = process.env.RUN_ID;',
        'if (run === "1") {',
        '  console.log("2026-12-10T04:01:02.123Z 04:01:02 [1/8] fail 架构守卫 · 3008ms · pid=1111 at 0x7fffa012 /tmp/bm-pre-push-lint-aaa/a.mjs");',
        '} else {',
        '  console.log("2026-12-10T04:09:55.999Z 04:09:55 [1/8] fail 架构守卫 · 4920ms · pid=9999 at 0xdeadbeef /tmp/bm-pre-push-lint-zzz/a.mjs");',
        '}',
        'process.exit(4);',
      ].join('\n'),
    },
    dirty: { 'app.mjs': 'export const x = 1;\n' },
  });
  const statePath = path.join(gitDir, 'agy-stop-gate-state.json');
  const first = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, conversationId: 'conv-saw' }, { env: { RUN_ID: '1' } });
  assert.equal(first.out.decision, 'continue');
  assert.equal(fs.existsSync(statePath), true);

  const second = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 1, conversationId: 'conv-saw' }, { env: { RUN_ID: '2' } });
  assert.deepEqual(second.out, { decision: '' });
  assert.match(second.stderr, /\[beiming-stop-gate\] SAME_ERROR_BREAKER/);
  assert.match(second.stderr, /STOP_LOSS_TRIGGERED/);
  assert.equal(fs.existsSync(statePath), false, '同错熔断后必须清状态文件');
});
test('护栏 6：全路径 fail-open（坏 JSON、空 stdin、非对象、非 git 目录、坏状态文件）', () => {
  const nonGitDir = path.join(TMP, `nongit-${++seq}`);
  fs.mkdirSync(nonGitDir, { recursive: true });
  assert.deepEqual(runGate(nonGitDir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }).out, { decision: '' });

  const { dir, gitDir } = makeTempRepo({
    files: { [MOCK_CHECK]: 'console.error("FAIL"); process.exit(4);\n' },
    dirty: { 'app.mjs': 'export const x = 1;\n' },
  });
  for (const bad of ['', '   ', '{broken json', '[]', '123', '"str"']) {
    assert.deepEqual(runGate(dir, bad).out, { decision: '' });
  }
  fs.writeFileSync(path.join(gitDir, 'agy-stop-gate-state.json'), '{broken');
  const recovered = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, conversationId: 'corrupt-ok' });
  assert.equal(recovered.out.decision, 'continue');
});

test('护栏 3 超时：20s 子进程硬超时并连同孙进程一起清理', () => {
  const pidFile = path.join(TMP, `grandchild-${++seq}.pid`);
  const { dir } = makeTempRepo({
    files: {
      [MOCK_CHECK]: [
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        `const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        'setTimeout(() => {}, 60000);',
      ].join('\n'),
    },
    dirty: { 'app.mjs': 'export const x = 1;\n' },
  });
  const t0 = Date.now();
  const res = runGate(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, conversationId: 'conv-timeout' }, { timeout: 30000 });
  const elapsed = Date.now() - t0;

  assert.equal(res.out.decision, 'continue');
  assert.match(res.out.reason, /rc=124/);
  assert.match(res.out.reason, /timed out after 20s/);
  assert.ok(elapsed >= 19000, `超时不应提前返回：${elapsed}ms`);

  const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  assert.equal(alive(childPid), false, '超时后必须连同孙进程一起终止');
});

test('并发状态同步：一会话通过清理不删掉另一会话的失败计数，两会话并发失败互不覆盖', async () => {
  const { dir, gitDir } = makeTempRepo({
    files: {
      [MOCK_CHECK]: [
        'const mode = process.env.CONC_MODE || "fail-fast";',
        'const delay = mode === "pass-slow" ? 450 : mode === "fail-slow" ? 400 : 50;',
        'setTimeout(() => {',
        '  if (mode === "pass-slow") process.exit(0);',
        '  console.error(`CONC_${mode}`);',
        '  process.exit(4);',
        '}, delay);',
      ].join('\n'),
    },
    dirty: { 'app.mjs': 'export const x = 1;\n' },
  });
  const statePath = path.join(gitDir, 'agy-stop-gate-state.json');

  // 场景 A：conv-pass 与 conv-fail 同时启动（都看到空状态），conv-fail 先失败写状态，conv-pass 后通过清理只删自己
  const [failFastRes, passSlowRes] = await Promise.all([
    runGateAsync(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, conversationId: 'conv-fail' }, { env: { CONC_MODE: 'fail-fast' } }),
    runGateAsync(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, conversationId: 'conv-pass' }, { env: { CONC_MODE: 'pass-slow' } }),
  ]);
  assert.equal(failFastRes.out.decision, 'continue');
  assert.deepEqual(passSlowRes.out, { decision: '' });
  const afterPass = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(afterPass['conv-fail']?.count, 1, '另一会话通过不能清掉 conv-fail 状态');
  assert.equal('conv-pass' in afterPass, false);

  // 场景 B：两个会话并发失败，写状态互不覆盖
  const [f1, f2] = await Promise.all([
    runGateAsync(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, conversationId: 'conv-c1' }, { env: { CONC_MODE: 'fail-fast' } }),
    runGateAsync(dir, { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, conversationId: 'conv-c2' }, { env: { CONC_MODE: 'fail-slow' } }),
  ]);
  assert.equal(f1.out.decision, 'continue');
  assert.equal(f2.out.decision, 'continue');
  const afterBoth = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(afterBoth['conv-fail']?.count, 1);
  assert.equal(afterBoth['conv-c1']?.count, 1);
  assert.equal(afterBoth['conv-c2']?.count, 1);
});

// 虚拟宿主驱动（参数依次是：门禁路径、pass|timeout、宿主截止线秒、仓库）：真 stop-gate.py + 虚拟时钟 + 可控桩。
const VIRTUAL_HOST = String.raw`
import fractions, importlib.util, io, json, os, subprocess, sys
gate_path, scenario, deadline, repo = sys.argv[1], sys.argv[2], float(sys.argv[3]), sys.argv[4]
spec = importlib.util.spec_from_file_location("stop_gate", gate_path)
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)

class HostTruncated(BaseException):
    """宿主 hook timeout 先到：等同 SIGKILL，绕过门禁的 fail-open，不会被伪装成放行。"""

class VirtualClock:
    """假时钟：读数是整微秒的有理数；只有有人在等（等锁退避、快检与回收超时）时时间才前进。"""
    ticks = 0
    def monotonic(self):
        return fractions.Fraction(self.ticks, 1_000_000)
    time = lambda self: 1700000000.0
    def advance(self, seconds):
        self.ticks += max(1, round(seconds * 1_000_000))
        if self.ticks > round(deadline * 1_000_000):
            raise HostTruncated(deadline)
    sleep = advance

clock, trace = VirtualClock(), []
def try_lock(_fd):
    """别的会话一直占着状态锁，直到等锁预算用尽的最后一次轮询才放：读锁等满整个预算。"""
    return clock.monotonic() >= gate.LOCK_WAIT_SECONDS

class HungCheck:
    """快检子进程桩：pass 在超时那一刻通过；timeout 拖满快检超时，强杀之后进程树仍不肯咽气（回收等满）。"""
    pid, returncode, stdout, stderr = 999_999, None, io.StringIO(), io.StringIO()
    def __init__(self, *_args, **_kwargs):
        pass
    def communicate(self, timeout=None):
        trace.append(timeout)
        clock.advance(timeout)
        if scenario == "pass":
            self.returncode = 0
            return "ALL_OK\n", ""
        raise subprocess.TimeoutExpired("node", timeout)
    poll = lambda self: self.returncode
    kill = lambda self: trace.append("kill")

class FakeSubprocess:
    """subprocess 桩：Popen 换成 HungCheck，其余（含真 git 用的 run）转给真模块，只有 Windows 分支的 taskkill 报不可用，门禁随后回落 proc.kill()。"""
    Popen = HungCheck
    def run(self, args, *rest, **kwargs):
        if os.path.basename(str(args[0])).lower() == "taskkill.exe":
            argv = [str(a) for a in args[1:]]; sw = [t.upper() for t in argv]
            # 逐 token 精确校验：/PID 与 HungCheck.pid 相邻成对，/T、/F 各为独立 token。拼接子串匹配会放过
            # /TREE /FORCE、/PID=0、缺 PID 值等畸形 argv；精确匹配下它们都不记 taskkill，门禁回落 proc.kill()，使期望
            # [taskkill, kill] 的 timeout 用例变红——即本桩的防回归价值。
            if any(argv[i].upper() == "/PID" and argv[i + 1] == str(HungCheck.pid) for i in range(len(argv) - 1)) and "/T" in sw and "/F" in sw: trace.append("taskkill")
            raise OSError("taskkill unavailable")
        return subprocess.run(args, *rest, **kwargs)
    def __getattr__(self, name):
        return getattr(subprocess, name)

gate.time, gate.try_lock_exclusive, gate.release_lock_exclusive, gate.subprocess = clock, try_lock, lambda _fd: None, FakeSubprocess()
gate.READONLY_MARKERS = (); os.environ.pop("ORCA_READ_ONLY", None)  # 摘掉宿主给门禁的只读豁免（环境变量与路径标记）
if os.environ.get("SIM_NT") == "1": os.name = "nt"  # 模拟 Windows：taskkill 桩报不可用回落 proc.kill()，本地复验 nt 分片路径
if hasattr(os, "killpg"):
    gate.os.killpg = lambda pid, sig: trace.append("killpg")
payload = json.dumps({"terminationReason": "NO_TOOL_CALL", "fullyIdle": True, "cwd": repo, "conversationId": "conv-headroom", "executionNum": 0})
out, report = io.StringIO(), {"truncated": False}
sys.stdin, sys.stdout, sys.stderr = io.StringIO(payload), out, io.StringIO()
try:
    report["rc"] = gate.main()
except HostTruncated:
    report["truncated"] = True
sys.__stdout__.write(json.dumps({**report, "stdout": out.getvalue(), "stderr": sys.stderr.getvalue(), "elapsed": float(clock.monotonic()), "trace": trace}) + "\n")
`;

// Deterministic Integration Test：不真睡、不断言墙钟——等锁退避、快检与回收的超时只推进虚拟时钟；宿主截止线取 hook timeout 减去真 Git 与 taskkill 预算，越过即截断。pass 是极限放行路径（读锁等满 5s + 快检拖到 20s 才通过 → 清状态放行），timeout 再叠 2s 回收（rc=124 拦停续跑）。强杀记号：POSIX 记 killpg；Windows taskkill 桩校验 /T /F /PID 后记 taskkill 并报不可用，回落 proc.kill() 记 kill。超时落盘的 last_fingerprint 是归一化输出（timed out after <DUR> (process tree)）的 sha1 前 12 位固定基线 b1a247b23e31。
test('Hook Timeout Headroom：极限叠加路径完整输出单行合法 JSON、不被宿主截断，且状态落盘/清理与防 fail-open 有据可查', () => {
  const b = gateBudget(), driver = path.join(TMP, 'virtual-host.py'), spent = b.LOCK_WAIT_SECONDS + b.CHECK_TIMEOUT_SECONDS;
  const env = { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}` };
  const now = 1700000000.0, other = { count: 1, last_fingerprint: 'otherfp', same_err_streak: 1, updated_at: now };
  const cases = [
    ['pass', spent, '', [b.CHECK_TIMEOUT_SECONDS], false],
    ['timeout', spent + b.REAP_TIMEOUT_SECONDS, 'continue', process.platform === 'win32' ? [b.CHECK_TIMEOUT_SECONDS, 'taskkill', 'kill', b.REAP_TIMEOUT_SECONDS] : [b.CHECK_TIMEOUT_SECONDS, 'killpg', b.REAP_TIMEOUT_SECONDS], false],
    ['timeout', spent + b.REAP_TIMEOUT_SECONDS, 'continue', [b.CHECK_TIMEOUT_SECONDS, 'taskkill', 'kill', b.REAP_TIMEOUT_SECONDS], true],
  ];
  fs.writeFileSync(driver, VIRTUAL_HOST);
  for (const [scenario, elapsed, decision, trace, simNt] of cases) {
    const tag = `${scenario}${simNt ? '(nt)' : ''}`;
    const { dir, gitDir } = makeTempRepo({ files: { [MOCK_CHECK]: 'process.exit(0);\n' }, dirty: { 'app.mjs': 'export const x = 1;\n' }, dirTag: `headroom-${scenario}${simNt ? '-nt' : ''}` });
    const statePath = path.join(gitDir, 'agy-stop-gate-state.json');
    if (scenario === 'pass') fs.writeFileSync(statePath, JSON.stringify({ 'conv-headroom': { count: 1, last_fingerprint: 'oldfp', same_err_streak: 1, updated_at: now }, 'conv-other': other }));
    const r = spawnSync(PY.cmd, [...(PY.args ?? []), driver, STOP_GATE, scenario, String(b.hookTimeout - b.GIT_TIMEOUT_SECONDS - b.TASKKILL_TIMEOUT_SECONDS), dir], { encoding: 'utf8', timeout: 60000, windowsHide: true, env: { ...env, SIM_NT: simNt ? '1' : '0' } });
    assert.equal(r.status, 0, `${tag}：虚拟宿主驱动崩溃：${r.stderr}`);
    const report = JSON.parse(r.stdout);
    assert.equal(report.truncated, false, `${tag}：虚拟墙钟 ${report.elapsed}s 越过宿主截止线，决定 JSON 被截断`);
    assert.equal(report.elapsed, elapsed, `${tag}：虚拟墙钟应恰为极限叠加（读锁等满预算之后快检才起跑，再叠回收）`);
    assert.deepEqual(report.trace, trace, `${tag}：快检与回收应各等满自己的超时；stderr=${report.stderr}`);
    const lines = report.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 1, `${tag}：stdout 必须是单行 JSON，实际：${JSON.stringify(report.stdout)}`);
    const out = JSON.parse(lines[0]); assert.equal(out.decision, decision);
    if (scenario === 'pass') {
      assert.equal(report.stderr, '', `${tag}：pass 必须真清状态放行，不得吐 stderr 告警（防 fail-open 伪通过）`);
      const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      assert.equal('conv-headroom' in saved, false, `${tag}：快检通过必须清掉本会话状态`);
      assert.deepEqual(saved['conv-other'], other, `${tag}：其他会话状态必须完整保留`);
    } else {
      assert.match(out.reason, new RegExp(`rc=124[\\s\\S]*timed out after ${b.CHECK_TIMEOUT_SECONDS}s`));
      const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const entry = saved['conv-headroom'];
      assert.ok(entry, `${tag}：timeout 必须把本会话失败状态落盘`);
      assert.equal(entry.count, 1, `${tag}：失败轮次应递增到 1`);
      assert.equal(entry.same_err_streak, 1, `${tag}：streak 应递增到 1`);
      assert.ok(/^[0-9a-f]{12}$/.test(entry.last_fingerprint) && entry.last_fingerprint === 'b1a247b23e31', `${tag}：失败指纹应为 12 位小写十六进制且严格等于固定基线 sha1 前 12 位`);
      assert.equal(entry.updated_at, now, `${tag}：应含落盘时间戳`);
    }
  }
});
