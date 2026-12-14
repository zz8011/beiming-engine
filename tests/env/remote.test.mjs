// 控制机 ↔ 工作站（tools/remote）：参数编码、机器档案校验，以及用本机目录传输（local）走完整流程——
// 按提交建工作树、整机槽位锁、运行、取回并核对 sha256、清理；远端失败的退出码透传；槽位被占 exit 5；中断时远端清理干净。
// 端到端部分在临时目录里建一个只含 tools/remote 及其 CLI 依赖的小仓库，代码包只有几 KB。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { shQuote, psQuote, encodePowerShell, remoteCommand, encodeToken, decodeToken } from '../../tools/remote/lib/shell.mjs';
import { validateMachine, resolveMachine, machinesFile } from '../../tools/remote/lib/profiles.mjs';
import { isRenderCommand, resolveUsageEvidence, runGrouped, stopChildGracefully } from '../../tools/remote/agent.mjs';
import { fetchOutputs, allFetched } from '../../tools/remote/cli.mjs';
import { createRemoteJobHandler, loadQueue, openWorkspace } from '../../beiming/jobs/index.mjs';

export const BEIMING_TEST_SERIAL = '取消后取回的墙钟上界（< 25 秒）';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// 整棵进程树能不能确认：Linux 上有 python3 时代理用子进程回收者看守整棵树；别的平台只能盯进程组，用量一律标不完整（cleanup-untracked）
const TREE = process.platform === 'linux' && spawnSync('python3', ['-c', 'import ctypes;raise SystemExit(ctypes.CDLL(None).prctl(36,1,0,0,0))']).status === 0;
const gapsHere = gaps => (TREE ? gaps : [...gaps, 'cleanup-untracked']);
const usageHere = gaps => (gapsHere(gaps).length ? 'incomplete' : 'complete');
const sha = p => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

test('参数编码：POSIX 单引号、PowerShell -EncodedCommand（UTF-16LE）、令牌只含 base64url 字符', () => {
  assert.equal(shQuote("it's"), `'it'\\''s'`);
  assert.equal(psQuote("it's"), `'it''s'`);
  const cmd = remoteCommand('powershell', ['node', 'D:/beiming-remote/bin/agent.mjs', 'run', "a b'c 中文"]);
  assert.match(cmd, /^powershell -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
  const script = Buffer.from(cmd.split(' ').pop(), 'base64').toString('utf16le');
  assert.match(script, /& 'node' 'D:\/beiming-remote\/bin\/agent\.mjs' 'run' 'a b''c 中文'; exit \$LASTEXITCODE$/);
  assert.equal(Buffer.from(encodePowerShell('x'), 'base64').toString('utf16le'), 'x');
  assert.equal(remoteCommand('posix', ['node', 'a b']), `'node' 'a b'`);
  const obj = { root: 'D:/r', cmd: ['node', '-e', 'console.log("引号\'与空格")'], env: { BEIMING_ANGLE: 'vulkan' } };
  const tok = encodeToken(obj);
  assert.match(tok, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeToken(tok), obj);
});

test('机器档案：root 只许 ASCII 且不含空格；ssh 传输要有目标；slots、env 的类型', () => {
  const ok = validateMachine('rtx', { ssh: 'u@h', shell: 'powershell', root: 'D:/beiming-remote' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.machine.slots, 1);
  const bad = validateMachine('x', { transport: 'ssh', shell: 'cmd', root: 'D:/北冥 远程', slots: 0, env: { A: 1 } });
  assert.equal(bad.errors.length, 5, bad.errors.join('\n'));
  assert.ok(bad.errors.some(e => /缺 ssh/.test(e)) && bad.errors.some(e => /不能有空格或中文/.test(e)));
  assert.equal(machinesFile({ BEIMING_MACHINES: '/x/m.json' }), path.resolve('/x/m.json'));
  assert.equal(machinesFile({ XDG_CONFIG_HOME: '/cfg' }), path.join('/cfg', 'beiming', 'machines.json'));
  const adhoc = resolveMachine('adhoc', { file: path.join(os.tmpdir(), `beiming-no-machines-${process.pid}.json`), overrides: { transport: 'local', root: '/tmp/r' } });
  assert.equal(adhoc.name, 'adhoc');
  assert.throws(() => resolveMachine('rtx', { file: path.join(os.tmpdir(), `beiming-no-machines-${process.pid}.json`) }), /机器档案里没有「rtx」/);
});

// ── 端到端（local 传输）──
function miniRepo() {
  // 取真实长路径：Windows runner 的临时目录是 8.3 短名（带 ~，例如 RUNNER~1），而机器档案的 root 不许出现 ~
  const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'beiming-remote-test-'));
  const repo = path.join(base, 'repo');
  for (const rel of ['tools/remote/cli.mjs', 'tools/remote/agent.mjs', 'tools/remote/lib/compare.mjs', 'tools/remote/lib/profiles.mjs', 'tools/remote/lib/shell.mjs', 'tools/remote/lib/transport.mjs', 'tools/env/lib/cli.mjs', 'core/foundation/cli.mjs', 'core/foundation/config.mjs', 'core/foundation/logger.mjs', 'core/foundation/redact-json.mjs']) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), path.join(repo, rel));
  }
  fs.writeFileSync(path.join(repo, '.gitignore'), 'out/\n');
  const g = (...a) => { const r = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q'); g('add', '-A'); g('commit', '-q', '-m', 'mini');
  return { base, repo, remote: path.join(base, 'remote'), head: g('rev-parse', 'HEAD') };
}
const cli = (m, args, opts = {}) => spawnSync(process.execPath, [path.join(m.repo, 'tools/remote/cli.mjs'), ...args], { cwd: m.repo, encoding: 'utf8', timeout: 120_000, maxBuffer: 16 << 20, ...opts });
const local = m => ['adhoc', '--transport', 'local', '--root', m.remote];
// 远端命令：写两个文件；一个由 --fetch 指定，另一个写进 --json 信封的 outputs 让 agent 自动取回
const WRITE = "const fs=require('fs');fs.mkdirSync('out/sub',{recursive:true});fs.writeFileSync('out/a.txt','甲'.repeat(1000));fs.writeFileSync('out/sub/b.bin',Buffer.alloc(70000,9));" +
  "console.log(JSON.stringify({ok:true,exitCode:0,command:'t',error:null,outputs:[{path:'out/sub/b.bin',sha256:null,kind:'t'}],runJson:null,warnings:[]}))";

test('remote run（local）：按提交建工作树运行，取回文件逐个核对 sha256，运行记录完整，远端清理干净', () => {
  const m = miniRepo();
  try {
    const r = cli(m, ['run', ...local(m), '--no-setup', '--fetch', 'out/a.txt', '--json', '--', 'node', '-e', WRITE]);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, true);
    const got = Object.fromEntries(j.outputs.filter(o => o.kind === 'remote-output').map(o => [o.path.split('/').slice(-2).join('/'), o]));
    assert.deepEqual(Object.keys(got).sort(), ['out/a.txt', 'sub/b.bin']);
    for (const o of j.outputs) assert.equal(sha(path.join(m.repo, o.path)), o.sha256, `${o.path} 的哈希与信封不符`);
    const run = JSON.parse(fs.readFileSync(path.join(m.repo, j.runJson), 'utf8'));
    assert.equal(run.sha, m.head);
    assert.equal(run.exitCode, 0);
    assert.ok(run.machine.hostname && run.machine.node && run.machine.platform);
    assert.deepEqual(run.fetchProblems, []);
    assert.equal(run.files.length, 2);
    // 远端：工作树删掉了，锁释放了，缓存仓库留着（下次只发增量）
    assert.deepEqual(fs.readdirSync(path.join(m.remote, 'runs')).filter(n => !n.endsWith('.json')), []);
    assert.deepEqual(fs.readdirSync(path.join(m.remote, 'locks')), []);
    assert.ok(fs.existsSync(path.join(m.remote, 'repo.git', 'HEAD')));
    // 第二次：缓存仓库已有这个提交，不再发代码包
    const r2 = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', 'console.log(1)']);
    assert.equal(r2.status, 0, r2.stderr);
    assert.doesNotMatch(r2.stderr, /发送代码包/);
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('remote run（local）：远端命令的退出码原样返回；槽位被占时 exit 5；工作区有未提交改动时拒绝', () => {
  const m = miniRepo();
  try {
    const fail = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', 'process.exit(6)']);
    assert.equal(fail.status, 6, fail.stderr);
    assert.equal(JSON.parse(fail.stdout).exitCode, 6);
    // 用一个活着的进程（本测试进程）占住唯一的槽位
    fs.mkdirSync(path.join(m.remote, 'locks'), { recursive: true });
    fs.writeFileSync(path.join(m.remote, 'locks', 'slot-0.json'), JSON.stringify({ pid: process.pid, host: os.hostname(), runId: 'other-run-0001', startedAt: 'x' }));
    const busy = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', '0']);
    assert.equal(busy.status, 5, busy.stderr);
    assert.match(JSON.parse(busy.stdout).error.message, /other-run-0001/);
    assert.deepEqual(fs.readdirSync(path.join(m.remote, 'runs')).filter(n => !n.endsWith('.json')), [], '槽位被占时也要删掉刚建的工作树');
    fs.rmSync(path.join(m.remote, 'locks', 'slot-0.json'));
    fs.appendFileSync(path.join(m.repo, 'tools/remote/README.txt'), 'x');
    spawnSync('git', ['add', 'tools/remote/README.txt'], { cwd: m.repo });
    const dirty = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', '0']);
    assert.equal(dirty.status, 2);
    assert.match(JSON.parse(dirty.stdout).error.message, /未提交的改动/);
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

// Windows 上 child.kill('SIGINT') 直接结束进程、不触发清理（真实的 Ctrl+C 走控制台事件），这条只在 POSIX 上跑
test('remote run（local）：控制机被中断时，远端结束子进程、删除工作树、释放锁，控制机 exit 130', { skip: process.platform === 'win32' && 'Windows 上无法用信号模拟 Ctrl+C' }, async () => {
  const m = miniRepo();
  const pidFile = path.join(m.base, 'child.pid');
  try {
    const child = spawn(process.execPath, [path.join(m.repo, 'tools/remote/cli.mjs'), 'run', ...local(m), '--no-setup', '--json', '--', 'node', '-e',
      `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 120000)`], { cwd: m.repo, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    const t0 = Date.now();
    while (!fs.existsSync(pidFile) && Date.now() - t0 < 30_000) await new Promise(r => setTimeout(r, 100));
    assert.ok(fs.existsSync(pidFile), '远端命令没有启动');
    const remotePid = +fs.readFileSync(pidFile, 'utf8');
    child.kill('SIGINT');
    const code = await new Promise(r => child.on('close', r));
    assert.equal(code, 130);
    assert.equal(JSON.parse(out).error.code, 'interrupted');
    await new Promise(r => setTimeout(r, 300));
    assert.throws(() => process.kill(remotePid, 0), /ESRCH/, '远端命令在中断后还活着');
    assert.deepEqual(fs.readdirSync(path.join(m.remote, 'runs')).filter(n => !n.endsWith('.json')), []);
    assert.deepEqual(fs.readdirSync(path.join(m.remote, 'locks')), []);
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('A7 -> A18 端到端：loadQueue + createRemoteJobHandler 调用真实 tools/remote/cli.mjs（local）并验签写账本', async () => {
  const m = miniRepo();
  const wsDir = path.join(m.base, 'workspace');
  try {
    const ws = openWorkspace(wsDir);
    const film = {
      format: 'film/3.0', id: 'remote-e2e', output: { size: [16, 16], fps: '24', frames: 1 },
      shots: [{ id: 's01', in: 0, out: 1, source: 'three', host: 'page', mode: 'build-script', entry: 'shots/s01.mjs', colorRef: 'scene' }],
      style: { view: { scene: 'linear', display: 'srgb' } }, predicates: { base: [] }, delivery: { master: 'test' },
    };
    fs.writeFileSync(ws.resolve('film.json'), JSON.stringify(film));
    fs.writeFileSync(ws.resolve('shots/s01.mjs'), 'export default 1;\n');
    ws.commitRevision(0);

    const dest = path.join(m.base, 'fetched-outputs');
    const queue = loadQueue(ws.root, {
      handlers: {
        remote: createRemoteJobHandler({
          cliPath: path.join(m.repo, 'tools/remote/cli.mjs'),
          cwd: m.repo,
          transport: 'local',
          root: m.remote,
          dest,
          verify: true,
        }),
      },
    });
    const job = queue.enqueue({
      kind: 'draft',
      handler: 'remote',
      rev: 0,
      payload: {
        machine: 'adhoc',
        commit: m.head,
        setup: false,
        fetch: ['out/a.txt'],
        command: ['node', '-e', WRITE],
      },
    });
    const done = await queue.runJob(job.id);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.result.ok, true);
    assert.equal(done.result.sha, m.head);
    assert.deepEqual(done.result.outputs.map(o => o.path).sort(), ['out/a.txt', 'out/sub/b.bin']);
    for (const o of done.result.outputs) {
      assert.equal(sha(path.join(dest, ...o.path.split('/'))), o.sha256);
    }
    const ledger = queue.readLedger();
    if (TREE) {
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].jobId, job.id);
      assert.equal(ledger[0].status, 'succeeded');
      assert.ok(ledger[0].wallMs >= 0);
    } else {
      // 确认不了整棵进程树：用量不完整，进待补账，不写零用量的行
      assert.equal(ledger.length, 0);
      const pending = queue.getJob(job.id).events.find(e => e.type === 'succeeded').pendingSettlement;
      assert.ok(pending?.recover.usageGaps.includes('cleanup-untracked'));
    }
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

// ── 停止路径上的用量：远端作业被取消或超时，作业系统最后结算到的是作业实际回报的 12 显卡秒、345 个 token ──
// 假工作站：local 传输，代理是本机子进程；远端命令收到中断时打印带用量的 C2 信封再退出。
const SPENT = { gpuSeconds: 12, renderedFrames: 3, deliveredFrames: 0, tokensByTier: { sonnet: 345 } };
const spendOnInt = pidFile => "const fs=require('fs');" +
  `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));` +
  "process.on('SIGINT',()=>{process.stdout.write(JSON.stringify({ok:false,exitCode:130,command:'t',error:{code:'interrupted',message:'中断'},outputs:[],runJson:null,warnings:[]," +
  `cost:${JSON.stringify(SPENT)}})+'\\n',()=>process.exit(130));});setInterval(()=>{},1000);`;

async function waitFor(check, ms = 30_000) {
  const t0 = Date.now();
  while (!check() && Date.now() - t0 < ms) await new Promise(r => setTimeout(r, 50));
  assert.ok(check(), '等待超时');
}

function makeJobWorkspace(base) {
  const ws = openWorkspace(path.join(base, 'workspace'));
  fs.writeFileSync(ws.resolve('film.json'), JSON.stringify({
    format: 'film/3.0', id: 'remote-stop', output: { size: [16, 16], fps: '24', frames: 1 },
    shots: [{ id: 's01', in: 0, out: 1, source: 'three', host: 'page', mode: 'build-script', entry: 'shots/s01.mjs', colorRef: 'scene' }],
    style: { view: { scene: 'linear', display: 'srgb' } }, predicates: { base: [] }, delivery: { master: 'test' },
  }));
  fs.writeFileSync(ws.resolve('shots/s01.mjs'), 'export default 1;\n');
  ws.commitRevision(0);
  return ws;
}

function remoteQueue(m, ws, extra = {}) {
  return loadQueue(ws.root, { handlers: { remote: createRemoteJobHandler({
    cliPath: path.join(m.repo, 'tools/remote/cli.mjs'), cwd: m.repo, transport: 'local', root: m.remote, verify: true, ...extra,
  }) } });
}

const enqueueRemote = (queue, m, command) => queue.enqueue({ kind: 'draft', handler: 'remote', rev: 0, payload: { machine: 'adhoc', commit: m.head, setup: false, command } });
const terminalOf = (queue, id) => queue.getJob(id).events.find(e => e.attempt === 1 && ['succeeded', 'failed', 'canceled', 'stopped'].includes(e.type));

// Linux（能确认整棵进程树）上结算到 12 显卡秒、345 个 token；别的平台确认不了，进待补账、已收到的用量就是这两个数
function assertSpentHere(queue, jobId, status) {
  if (TREE) return assertSpentRow(queue, jobId, status);
  const pending = terminalOf(queue, jobId).pendingSettlement;
  assert.ok(pending, '确认不了整棵进程树时应进待补账');
  assert.ok(pending.recover.usageGaps.includes('cleanup-untracked'));
  assert.equal(pending.received.gpuSeconds, 12);
  assert.equal(queue.readLedger().filter(r => r.jobId === jobId).length, 0, '不许写零用量的行');
}

function assertSpentRow(queue, jobId, status) {
  const rows = queue.readLedger().filter(r => r.jobId === jobId);
  assert.equal(rows.length, 1, '这一轮应恰好一行');
  assert.equal(rows[0].status, status);
  assert.equal(rows[0].gpuSeconds, 12);
  assert.equal(rows[0].gpuKnown, true);
  assert.equal(rows[0].totalTokens, 345);
  assert.equal(rows[0].tokensByTier.sonnet, 345);
  assert.equal(terminalOf(queue, jobId).pendingSettlement, undefined, '拿到了真实用量，不该停在待补账');
}

// 补齐：把这一轮完整的运行记录放到找回标识指向的本机路径，读账时作业系统应按它结算
function backfillRecord(pending, m) {
  fs.mkdirSync(path.dirname(pending.recover.manifestPath), { recursive: true });
  fs.writeFileSync(pending.recover.manifestPath, JSON.stringify({
    schemaVersion: 1, runId: pending.recover.runId, sha: m.head, exitCode: 130, error: 'interrupted', files: [], fetched: [], fetchProblems: [],
    wallSeconds: 7, usage: 'complete', usageGaps: [], cleanup: 'complete',
    envelope: { ok: false, exitCode: 130, error: { code: 'interrupted', message: '中断' }, cost: SPENT },
  }));
}

test('remote run（local）：开跑即在标准错误告知运行编号与运行记录路径；中断后信封带 runJson 与 remote.runId，运行记录带作业回报的用量', { skip: process.platform === 'win32' && 'Windows 上无法用信号模拟 Ctrl+C' }, async () => {
  const m = miniRepo();
  const pidFile = path.join(m.base, 'child.pid');
  try {
    const child = spawn(process.execPath, [path.join(m.repo, 'tools/remote/cli.mjs'), 'run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', spendOnInt(pidFile)], { cwd: m.repo, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    await waitFor(() => fs.existsSync(pidFile));
    const started = err.split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).find(j => j?.event === 'remote.run-started');
    assert.ok(started, `远端命令开跑前没有告知运行编号：${err}`);
    assert.match(started.remote.runId, new RegExp(`-${m.head.slice(0, 7)}-`));
    assert.equal(started.runJson, `out/remote/adhoc/${started.remote.runId}.json`);
    child.kill('SIGINT');
    const code = await new Promise(r => child.on('close', r));
    assert.equal(code, 130);
    const env = JSON.parse(out);
    assert.equal(env.error.code, 'interrupted');
    assert.equal(env.runJson, started.runJson);
    assert.equal(env.remote.runId, started.remote.runId);
    const record = JSON.parse(fs.readFileSync(path.join(m.repo, env.runJson), 'utf8'));
    assert.equal(record.runId, started.remote.runId);
    assert.equal(record.sha, m.head);
    assert.equal(record.exitCode, 130);
    assert.deepEqual(record.envelope.cost, SPENT);
    assert.equal(record.usage, usageHere([]));
    assert.deepEqual(record.usageGaps, gapsHere([]));
    assert.equal(record.cleanup, 'complete');
    assert.equal(env.remote.usage, usageHere([]));
    assert.ok(record.timing.total >= 0 && record.wallSeconds >= 0);
    assert.deepEqual(fs.readdirSync(path.join(m.remote, 'runs')).filter(n => !n.endsWith('.json')), [], '远端工作树应删掉');
    assert.deepEqual(fs.readdirSync(path.join(m.remote, 'locks')), [], '锁应释放');
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('remote run（local）：正常结束的运行记录也带作业回报的显卡秒与分档 token', () => {
  const m = miniRepo();
  try {
    const cmd = `console.log(JSON.stringify({ok:true,exitCode:0,command:'t',error:null,outputs:[],runJson:null,warnings:[],cost:${JSON.stringify(SPENT)}}))`;
    const r = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', cmd]);
    assert.equal(r.status, 0, r.stderr);
    const record = JSON.parse(fs.readFileSync(path.join(m.repo, JSON.parse(r.stdout).runJson), 'utf8'));
    assert.deepEqual(record.envelope.cost, SPENT);
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('端到端取消：真实命令行 + 假工作站，取消之后作业系统结算到 12 显卡秒、345 个 token', { skip: process.platform === 'win32' && 'Windows 上没有优雅的中断信号' }, async () => {
  const m = miniRepo();
  const pidFile = path.join(m.base, 'child.pid');
  try {
    const queue = remoteQueue(m, makeJobWorkspace(m.base));
    const job = enqueueRemote(queue, m, ['node', '-e', spendOnInt(pidFile)]);
    const running = queue.runJob(job.id);
    await waitFor(() => fs.existsSync(pidFile));
    const done = await queue.cancelJob(job.id);
    assert.equal(done.status, 'canceled');
    await running;
    assertSpentHere(queue, job.id, 'canceled');
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('端到端超时：派发超时之后作业系统结算到 12 显卡秒、345 个 token', { skip: process.platform === 'win32' && 'Windows 上没有优雅的中断信号' }, async () => {
  const m = miniRepo();
  const pidFile = path.join(m.base, 'child.pid');
  try {
    const queue = remoteQueue(m, makeJobWorkspace(m.base), { timeoutMs: 6000 });
    const job = enqueueRemote(queue, m, ['node', '-e', spendOnInt(pidFile)]);
    const done = await queue.runJob(job.id);
    assert.ok(fs.existsSync(pidFile), '远端命令应已开跑后才超时');
    assert.equal(done.status, 'failed');
    assert.match(String(done.error), /超时/);
    assertSpentHere(queue, job.id, 'failed');
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('端到端取消：代理写运行记录失败时，作业系统标待补账（找回标识带运行编号与路径），不记零用量', { skip: process.platform === 'win32' && 'Windows 上没有优雅的中断信号' }, async () => {
  const m = miniRepo();
  const pidFile = path.join(m.base, 'child.pid');
  try {
    const queue = remoteQueue(m, makeJobWorkspace(m.base));
    const job = enqueueRemote(queue, m, ['node', '-e', spendOnInt(pidFile)]);
    const running = queue.runJob(job.id);
    await waitFor(() => fs.existsSync(pidFile));
    const runId = fs.readdirSync(path.join(m.remote, 'runs')).find(n => !n.endsWith('.json') && !n.endsWith('.bundle'));
    fs.mkdirSync(path.join(m.remote, 'runs', `${runId}.json`));   // 同名目录挡住代理写运行记录
    const done = await queue.cancelJob(job.id);
    assert.equal(done.status, 'canceled');
    await running;
    assert.equal(queue.readLedger().filter(r => r.jobId === job.id).length, 0, '没拿到用量不许写零用量的行');
    const pending = terminalOf(queue, job.id).pendingSettlement;
    assert.ok(pending, '应标记待补账');
    assert.equal(pending.recover.runId, runId);
    assert.equal(pending.recover.manifestPath, path.join(m.repo, 'out', 'remote', 'adhoc', `${runId}.json`));
    backfillRecord(pending, m);
    assertSpentRow(queue, job.id, 'canceled');
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('端到端取消：工作站代理的回报传不回来、取回超时时，命令行限时退出，作业系统标待补账，不记零用量', { skip: process.platform === 'win32' && 'Windows 上没有优雅的中断信号' }, async () => {
  const m = miniRepo();
  const pidFile = path.join(m.base, 'child.pid');
  const sleeperFile = path.join(m.base, 'sleeper.pid');
  // 机器档案里的 node 换成一个包装：run 这一步把代理的输出丢掉，代理退出后还留一个拿着输出管道的进程，像断了线又不释放的连接
  const wrapper = path.join(m.base, 'lossy-node.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nif [ "$2" = run ]; then ${JSON.stringify(process.execPath)} "$@" >/dev/null; sleep 60 & echo $! > ${JSON.stringify(sleeperFile)}; wait; exit 0; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
  const machines = path.join(m.base, 'machines.json');
  fs.writeFileSync(machines, JSON.stringify({ machines: { lossy: { transport: 'local', root: m.remote, node: wrapper } } }));
  try {
    const queue = loadQueue(makeJobWorkspace(m.base).root, { handlers: { remote: createRemoteJobHandler({ cliPath: path.join(m.repo, 'tools/remote/cli.mjs'), cwd: m.repo, machinesFile: machines, verify: true }) } });
    const job = queue.enqueue({ kind: 'draft', handler: 'remote', rev: 0, payload: { machine: 'lossy', commit: m.head, setup: false, command: ['node', '-e', spendOnInt(pidFile)] } });
    const running = queue.runJob(job.id);
    await waitFor(() => fs.existsSync(pidFile));
    const t0 = Date.now();
    const done = await queue.cancelJob(job.id);
    assert.equal(done.status, 'canceled');
    await running;
    assert.ok(Date.now() - t0 < 25_000, '取回要有时限，不能让取消一直挂着');
    const pending = terminalOf(queue, job.id).pendingSettlement;
    assert.ok(pending, '应标记待补账');
    assert.match(pending.recover.runId, new RegExp(`-${m.head.slice(0, 7)}-`));
    assert.equal(pending.recover.manifestPath, path.join(m.repo, 'out', 'remote', 'lossy', `${pending.recover.runId}.json`));
    assert.equal(fs.existsSync(pending.recover.manifestPath), false, '命令行没拿到运行记录');
    // 读账时按运行编号向工作站重取它持久化的那份运行记录
    if (TREE) {
      assertSpentRow(queue, job.id, 'canceled');
      assert.equal(JSON.parse(fs.readFileSync(pending.recover.manifestPath, 'utf8')).refetched, true);
    } else {
      assert.equal(queue.readLedger().filter(r => r.jobId === job.id).length, 0, '重取到的记录标明不完整，不许结算');
      assert.equal(JSON.parse(fs.readFileSync(pending.recover.manifestPath, 'utf8')).refetched, true);
      backfillRecord(pending, m);
      assertSpentRow(queue, job.id, 'canceled');
    }
  } finally {
    // 只清理本测试的包装脚本亲手起的那个进程
    try { process.kill(+fs.readFileSync(sleeperFile, 'utf8'), 'SIGKILL'); } catch { /* 已不在 */ }
    fs.rmSync(m.base, { recursive: true, force: true });
  }
});

test('远端命令留下另开进程组、拿着输出管道的后代：代理限时销毁管道，照常写运行记录（用量不完整）', { skip: process.platform === 'win32' && 'Windows 上没有优雅的中断信号' }, async () => {
  const m = miniRepo();
  const pidFile = path.join(m.base, 'child.pid');
  const orphanFile = path.join(m.base, 'orphan.pid');
  const stuck = "const fs=require('fs');const {spawn}=require('child_process');" +
    `const o=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:['ignore','inherit','inherit']});fs.writeFileSync(${JSON.stringify(orphanFile)},String(o.pid));` +
    `fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));process.on('SIGINT',()=>{});setInterval(()=>{},1000);`;
  try {
    const run = await startRun(m, stuck);
    await waitFor(() => fs.existsSync(pidFile) && fs.existsSync(orphanFile));
    run.child.kill('SIGINT');
    assert.equal(await run.closed, 130);
    const env = JSON.parse(run.io.out);
    const record = JSON.parse(fs.readFileSync(path.join(m.repo, env.runJson), 'utf8'));
    assert.equal(record.usage, 'incomplete');
    assert.deepEqual(record.usageGaps, gapsHere(['no-cost', 'interrupted']));
    assert.equal(env.remote.usage, 'incomplete');
    assert.equal(alivePid(+fs.readFileSync(pidFile, 'utf8')), false, '本次进程组的首领应已强杀');
    if (TREE) assert.equal(alivePid(+fs.readFileSync(orphanFile, 'utf8')), false, '另开会话的后代也在本次的进程树里，中断时应一并强杀');
  } finally {
    try { process.kill(+fs.readFileSync(orphanFile, 'utf8'), 'SIGKILL'); } catch { /* 已不在 */ }
    fs.rmSync(m.base, { recursive: true, force: true });
  }
});

// 起一个远端命令、等它开跑、读到开跑告知；返回子进程句柄与输出
async function startRun(m, command, { args = local(m), extra = [], env = process.env } = {}) {
  const child = spawn(process.execPath, [path.join(m.repo, 'tools/remote/cli.mjs'), 'run', ...args, '--no-setup', ...extra, '--json', '--', 'node', '-e', command], { cwd: m.repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const io = { out: '', err: '' };
  child.stdout.on('data', d => { io.out += d; });
  child.stderr.on('data', d => { io.err += d; });
  const closed = new Promise(r => child.on('close', r));
  const started = () => io.err.split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).find(j => j?.event === 'remote.run-started');
  return { child, io, closed, started };
}
// 僵尸不算活着（不带 init 的容器里退出的进程会一直留着僵尸）
const alivePid = pid => {
  try { process.kill(pid, 0); } catch (e) { return e.code === 'EPERM'; }
  if (process.platform !== 'linux') return true;
  try { const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return st[st.lastIndexOf(')') + 2] !== 'Z'; } catch { return false; }
};

test('中断时远端命令没交回用量：运行记录与中断信封明确标出用量不完整', { skip: process.platform === 'win32' && 'Windows 上无法用信号模拟 Ctrl+C' }, async () => {
  const m = miniRepo();
  const pidFile = path.join(m.base, 'child.pid');
  try {
    const run = await startRun(m, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`);
    await waitFor(() => fs.existsSync(pidFile));
    run.child.kill('SIGINT');
    assert.equal(await run.closed, 130);
    const env = JSON.parse(run.io.out);
    const record = JSON.parse(fs.readFileSync(path.join(m.repo, env.runJson), 'utf8'));
    assert.equal(record.envelope, null);
    assert.equal(record.usage, 'incomplete');
    assert.deepEqual(record.usageGaps, gapsHere(['no-cost', 'interrupted']));
    assert.equal(env.remote.usage, 'incomplete');
    assert.deepEqual(env.remote.usageGaps, gapsHere(['no-cost', 'interrupted']));
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('中断时远端命令先退出、同组子进程不理中断：代理清空本次的进程组之后才写运行记录、释放槽位', { skip: process.platform === 'win32' && 'Windows 上没有进程组' }, async () => {
  const m = miniRepo();
  const pidFile = path.join(m.base, 'child.pid');
  const kidFile = path.join(m.base, 'kid.pid');
  // 首领收到中断交回用量就退出；它起的同组子进程不理中断、也不拿输出管道，一直在跑
  const cmd = "const fs=require('fs');const {spawn}=require('child_process');" +
    `const k=spawn(process.execPath,['-e',"process.on('SIGINT',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(kidFile)},String(k.pid));` +
    `fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));` +
    "process.on('SIGINT',()=>{process.stdout.write(JSON.stringify({ok:false,exitCode:130,command:'t',error:null,outputs:[],runJson:null,warnings:[]," +
    `cost:${JSON.stringify(SPENT)}})+'\\n',()=>process.exit(130));});setInterval(()=>{},1000);`;
  let kid;
  try {
    const run = await startRun(m, cmd);
    await waitFor(() => fs.existsSync(pidFile) && fs.existsSync(kidFile));
    kid = +fs.readFileSync(kidFile, 'utf8');
    run.child.kill('SIGINT');
    assert.equal(await run.closed, 130);
    assert.equal(alivePid(kid), false, '同组子进程在运行记录写出时还活着');
    const record = JSON.parse(fs.readFileSync(path.join(m.repo, JSON.parse(run.io.out).runJson), 'utf8'));
    assert.equal(record.cleanup, 'complete');
    assert.equal(record.usage, usageHere([]));
    assert.deepEqual(fs.readdirSync(path.join(m.remote, 'locks')), []);
  } finally {
    if (kid && alivePid(kid)) process.kill(kid, 'SIGKILL');   // 只清本测试的远端命令亲手起的那个子进程
    fs.rmSync(m.base, { recursive: true, force: true });
  }
});

test('命令行被强杀（代理的 stdin、stderr 一起断开）：代理不因写日志出错退出，照常写运行记录并清理', { skip: process.platform === 'win32' && 'Windows 上无法用信号模拟' }, async () => {
  const m = miniRepo();
  const pidFile = path.join(m.base, 'child.pid');
  try {
    // 远端命令收到中断后还往标准错误写日志，再交回用量
    const cmd = spendOnInt(pidFile).replace("process.on('SIGINT',()=>{", "process.on('SIGINT',()=>{for(let i=0;i<50;i++)process.stderr.write('收尾日志 '+i+'\\n');");
    const run = await startRun(m, cmd);
    await waitFor(() => fs.existsSync(pidFile) && run.started());
    const runId = run.started().remote.runId;
    run.child.kill('SIGKILL');
    await run.closed;
    const record = path.join(m.remote, 'runs', `${runId}.json`);
    await waitFor(() => fs.existsSync(record) && fs.readdirSync(path.join(m.remote, 'locks')).length === 0 && !fs.existsSync(path.join(m.remote, 'runs', runId)), 20_000);
    const rec = JSON.parse(fs.readFileSync(record, 'utf8'));
    assert.deepEqual(rec.envelope.cost, SPENT);
    assert.equal(rec.usage, usageHere([]));
    assert.equal(alivePid(+fs.readFileSync(pidFile, 'utf8')), false);
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('取回产物、写好本机运行记录之后、等远端清理时被中断：复用已落盘的记录，不覆盖已核验的交付清单', { skip: process.platform === 'win32' && 'Windows 上无法用信号模拟 Ctrl+C' }, async () => {
  const m = miniRepo();
  // 机器档案里的 node 换成一个包装：远端清理这一步先停 5 秒，好在这时中断
  const wrapper = path.join(m.base, 'slow-node.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nif [ "$2" = cleanup ]; then sleep 5; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
  const machines = path.join(m.base, 'machines.json');
  fs.writeFileSync(machines, JSON.stringify({ machines: { slow: { transport: 'local', root: m.remote, node: wrapper } } }));
  try {
    const run = await startRun(m, WRITE, { args: ['slow', '--machines', machines], extra: ['--fetch', 'out/a.txt'] });
    await waitFor(() => run.started());
    const recordFile = path.join(m.repo, run.started().runJson);
    await waitFor(() => fs.existsSync(recordFile));
    await new Promise(r => setTimeout(r, 300));
    const before = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.equal(before.fetched.length, 2);
    run.child.kill('SIGINT');
    assert.equal(await run.closed, 130);
    const env = JSON.parse(run.io.out);
    assert.equal(env.runJson, run.started().runJson);
    const after = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.deepEqual(after.fetched, before.fetched, '已核验的交付清单被覆盖');
    assert.deepEqual(after.fetchProblems, []);
    assert.equal(after.exitCode, 0);
    assert.ok(env.outputs.some(o => o.kind === 'remote-output'), '中断信封应带上已取回的产物');
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('端到端：远端槽位被占、命令没开跑就失败时，作业系统按失败结算一行（命令没跑，用量完整），不挂成待补账', async () => {
  const m = miniRepo();
  try {
    fs.mkdirSync(path.join(m.remote, 'locks'), { recursive: true });
    fs.writeFileSync(path.join(m.remote, 'locks', 'slot-0.json'), JSON.stringify({ pid: process.pid, host: os.hostname(), runId: 'other-run-0001', startedAt: 'x' }));
    const queue = remoteQueue(m, makeJobWorkspace(m.base));
    const job = enqueueRemote(queue, m, ['node', '-e', '0']);
    const done = await queue.runJob(job.id);
    assert.equal(done.status, 'failed');
    const rows = queue.readLedger().filter(r => r.jobId === job.id);
    assert.equal(rows.length, 1, '命令没开跑，用量是确定的，不该挂待补账');
    assert.equal(rows[0].status, 'failed');
    assert.equal(terminalOf(queue, job.id).pendingSettlement, undefined);
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

// ── 什么情况下判「完整」：只有三条路径（正常成功且有用量、正常成功且无用量、确认未启动），每条都核对本轮的运行编号 ──
test('命令自己以非零退出、被信号结束，又没交回用量：运行记录标不完整并写明是哪一种；只有退出码 0 正常结束才不要求用量', () => {
  const m = miniRepo();
  try {
    const record = r => JSON.parse(fs.readFileSync(path.join(m.repo, JSON.parse(r.stdout).runJson), 'utf8'));
    const nonzero = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', 'process.exit(3)']);
    assert.equal(nonzero.status, 3, nonzero.stderr);
    assert.equal(record(nonzero).usage, 'incomplete');
    assert.deepEqual(record(nonzero).usageGaps, gapsHere(['no-cost', 'exit-nonzero']));
    assert.deepEqual(JSON.parse(nonzero.stdout).remote.usageGaps, gapsHere(['no-cost', 'exit-nonzero']));
    const killed = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', "process.kill(process.pid, 'SIGKILL')"]);
    assert.equal(record(killed).usage, 'incomplete');
    // Windows 没有信号终止：进程自己 kill 自己是 TerminateProcess，Node 的 exit 事件给 code 1、signal null，所以记成 exit-nonzero
    assert.equal(record(killed).usage, 'incomplete');
    assert.deepEqual(record(killed).usageGaps, gapsHere(['no-cost', process.platform === 'win32' ? 'exit-nonzero' : 'exit-signal']));
    assert.equal(record(killed).exitSignal, process.platform === 'win32' ? null : 9);
    const clean = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', '0']);
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(record(clean).usage, usageHere([]));
    assert.deepEqual(record(clean).usageGaps, gapsHere([]));
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('端到端：命令以非零退出、被信号结束，没交回用量时，作业系统进待补账，不按耗时结算', async () => {
  const m = miniRepo();
  try {
    const queue = remoteQueue(m, makeJobWorkspace(m.base));
    const job = enqueueRemote(queue, m, ['node', '-e', 'process.exit(3)']);
    const done = await queue.runJob(job.id);
    assert.equal(done.status, 'failed');
    assert.equal(queue.readLedger().filter(r => r.jobId === job.id).length, 0, '不许只按耗时结算');
    assert.ok(terminalOf(queue, job.id).pendingSettlement.recover.usageGaps.includes('exit-nonzero'));
    // 被信号结束（Windows 上表现为非零退出，见上一条测试）：同样标不完整、进待补账、不按耗时结算
    const killed = enqueueRemote(queue, m, ['node', '-e', "process.kill(process.pid, 'SIGKILL')"]);
    assert.equal((await queue.runJob(killed.id)).status, 'failed');
    assert.equal(queue.readLedger().filter(r => r.jobId === killed.id).length, 0, '不许只按耗时结算');
    const gaps = terminalOf(queue, killed.id).pendingSettlement.recover.usageGaps;
    assert.ok(gaps.includes('no-cost') && gaps.includes(process.platform === 'win32' ? 'exit-nonzero' : 'exit-signal'), String(gaps));
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('命令用仓库命令行的多行格式回报用量：只认标准输出末尾那个完整的信封；前面的阶段信封、空 cost、退出码对不上的都不算', { skip: process.platform === 'win32' && 'Windows 上无法用信号模拟 Ctrl+C' }, async () => {
  const m = miniRepo();
  const pidFile = path.join(m.base, 'child.pid');
  try {
    const record = r => JSON.parse(fs.readFileSync(path.join(m.repo, JSON.parse(r.stdout).runJson), 'utf8'));
    const stage = "console.log(JSON.stringify({ok:true,exitCode:0,command:'stage',error:null,outputs:[],runJson:null,warnings:[],cost:{gpuSeconds:1}}));";
    const final = `console.log(JSON.stringify({schemaVersion:1,ok:true,exitCode:0,command:'build',error:null,outputs:[],runJson:null,warnings:[],data:{},cost:${JSON.stringify(SPENT)}},null,2));`;
    const multi = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', stage + final]);
    assert.equal(multi.status, 0, multi.stderr);
    assert.deepEqual(record(multi).envelope.cost, SPENT, '应取末尾的多行最终信封，不是前面的阶段信封');
    // 只有阶段信封、命令随后以非零退出：阶段信封不是最终的，不采信
    const staged = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', stage + 'process.exitCode = 3;']);
    assert.equal(record(staged).envelope, null);
    assert.ok(record(staged).usageGaps.includes('no-cost'));
    // 中断后交回空 cost：不能证明完整
    const run = await startRun(m, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, '1');` +
      "process.on('SIGINT',()=>{process.stdout.write(JSON.stringify({schemaVersion:1,ok:false,exitCode:130,command:'t',error:null,outputs:[],runJson:null,warnings:[],cost:{}},null,2)+'\\n',()=>process.exit(130));});setInterval(()=>{},1000);");
    await waitFor(() => fs.existsSync(pidFile));
    run.child.kill('SIGINT');
    assert.equal(await run.closed, 130);
    const rec = JSON.parse(fs.readFileSync(path.join(m.repo, JSON.parse(run.io.out).runJson), 'utf8'));
    assert.deepEqual(rec.envelope.cost, {});
    assert.deepEqual(rec.usageGaps, gapsHere(['no-cost', 'interrupted']));
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

// 注入的执行函数：本轮登记的运行编号、上一轮的编号、本轮的作业实例
const RSHA = 'abcdef0123456789abcdef0123456789abcdef01';
const CUR = `20261201-100000-${RSHA.slice(0, 7)}-aaaa`;
const OLD = `20261201-090000-${RSHA.slice(0, 7)}-bbbb`;
function runnerQueue(base, runner) {
  return loadQueue(makeJobWorkspace(base).root, { handlers: { remote: createRemoteJobHandler({ runner, verify: false }) } });
}
const runnerJob = queue => queue.enqueue({ kind: 'draft', handler: 'remote', rev: 0, payload: { machine: 'rtx', commit: RSHA, command: ['node', 'render.mjs'] } });

test('执行器登记了本轮编号、却交回上一轮的内联运行记录：派发报运行编号不符，这一轮进待补账，不按耗时结算', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-run-mismatch-'));
  try {
    const queue = runnerQueue(base, async (plan, { onRunRecord }) => {
      onRunRecord({ runId: CUR });
      return { ok: true, exitCode: 0, sha: RSHA, runId: CUR, remote: { runId: CUR, usage: 'complete', usageGaps: [] },
        manifest: { schemaVersion: 1, runId: OLD, sha: RSHA, exitCode: 0, files: [], usage: 'complete', usageGaps: [], envelope: { ok: true, exitCode: 0, cost: SPENT } } };
    });
    const job = runnerJob(queue);
    const done = await queue.runJob(job.id);
    assert.equal(done.status, 'failed');
    assert.match(String(done.error), /运行编号/);
    assert.equal(queue.readLedger().filter(r => r.jobId === job.id).length, 0, '运行记录不是本轮的，不许结算');
    assert.ok(terminalOf(queue, job.id).pendingSettlement);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('「未启动」回执：运行编号与作业实例都对上本轮登记的才按实测耗时结算；没登记编号、编号不对、实例不对都进待补账', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-receipt-'));
  try {
    const cases = [
      { name: '对上', register: CUR, receipt: inst => ({ status: 'not-started', runId: CUR, instance: inst }), settles: true },
      { name: '没登记', register: null, receipt: inst => ({ status: 'not-started', runId: CUR, instance: inst }), settles: false },
      { name: '编号不对', register: CUR, receipt: inst => ({ status: 'not-started', runId: OLD, instance: inst }), settles: false },
      { name: '实例不对', register: CUR, receipt: () => ({ status: 'not-started', runId: CUR, instance: 'someone-else' }), settles: false },
    ];
    for (const c of cases) {
      let instance;
      const queue = runnerQueue(path.join(base, c.name), async (plan, { onRunRecord }) => {
        if (c.register) onRunRecord({ runId: c.register });
        return { ok: false, exitCode: 5, error: { code: 'busy', message: '槽位被占' }, remote: { runId: c.register ?? CUR, usage: 'complete', usageGaps: [], receipt: c.receipt(instance) } };
      });
      const job = runnerJob(queue);
      instance = queue.getJob(job.id).instance;
      assert.equal(typeof instance, 'string');
      const done = await queue.runJob(job.id);
      assert.equal(done.status, 'failed', c.name);
      const rows = queue.readLedger().filter(r => r.jobId === job.id);
      assert.equal(rows.length, c.settles ? 1 : 0, c.name);
      assert.equal(Boolean(terminalOf(queue, job.id).pendingSettlement), !c.settles, c.name);
      if (c.settles) assert.equal(rows[0].gpuKnown, false, '没开跑的这一轮只按实测耗时记，显卡秒记未知');
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('传代码包时被中断：信封带已分配的运行编号与「未启动」回执', { skip: process.platform === 'win32' && 'Windows 上无法用信号模拟 Ctrl+C' }, async () => {
  const m = miniRepo();
  try {
    // 加一个大的不可压缩文件，让打代码包需要一点时间，中断落在开跑告知之后、远端开跑之前
    fs.writeFileSync(path.join(m.repo, 'big.bin'), randomBytes(96 << 20));
    const g = (...a) => assert.equal(spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: m.repo }).status, 0);
    g('add', 'big.bin'); g('commit', '-q', '-m', 'big');
    const run = await startRun(m, 'setInterval(()=>{},1000)');
    await waitFor(() => run.started());
    run.child.kill('SIGINT');
    assert.equal(await run.closed, 130);
    const env = JSON.parse(run.io.out);
    assert.deepEqual(env.remote.receipt, { status: 'not-started', runId: run.started().remote.runId, instance: null });
    assert.equal(env.remote.usage, 'complete');
    assert.equal(env.runJson, null);
    assert.equal(fs.existsSync(path.join(m.remote, 'runs', run.started().remote.runId)), false, '远端不该开跑');
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('首领先退出、留下另开进程组和另开会话的后代：槽位不放、记录标不完整；后代都退出后槽位才放', { skip: !TREE && '只有 Linux（有 python3）上能确认整棵进程树', timeout: 120_000 }, async () => {
  const m = miniRepo();
  const release = path.join(m.base, 'release');
  const sessFile = path.join(m.base, 'sess.pid');
  const grpFile = path.join(m.base, 'grp.pid');
  // 首领起两个后代就以 0 退出：一个另开会话（detached），一个只另开进程组（setpgid），都不拿输出管道，等放行文件出现才退出
  const wait = `while(!fs.existsSync(${JSON.stringify(release)}))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);`;
  const cmd = "const fs=require('fs');const {spawn}=require('child_process');" +
    `const a=spawn(process.execPath,['-e',${JSON.stringify(`const fs=require('fs');${wait}`)}],{detached:true,stdio:'ignore'});a.unref();fs.writeFileSync(${JSON.stringify(sessFile)},String(a.pid));` +
    `const b=spawn('python3',['-c',${JSON.stringify(`import os,time\nos.setpgid(0,0)\nwhile not os.path.exists(${JSON.stringify(release)}): time.sleep(0.05)`)}],{stdio:'ignore'});b.unref();fs.writeFileSync(${JSON.stringify(grpFile)},String(b.pid));`;
  try {
    const r = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', cmd]);
    assert.equal(r.status, 0, r.stderr);
    const rec = JSON.parse(fs.readFileSync(path.join(m.repo, JSON.parse(r.stdout).runJson), 'utf8'));
    assert.equal(rec.cleanup, 'tree-alive');
    assert.equal(rec.usage, 'incomplete');
    assert.deepEqual(rec.usageGaps, ['cleanup-tree-alive']);
    assert.equal(JSON.parse(r.stdout).remote.usage, 'incomplete');
    const lock = JSON.parse(fs.readFileSync(path.join(m.remote, 'locks', 'slot-0.json'), 'utf8'));
    assert.ok(alivePid(lock.pid), '槽位应由看守进程占着');
    const busy = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', '0']);
    assert.equal(busy.status, 5, '后代还在跑时槽位不该放');
    fs.writeFileSync(release, '');
    await waitFor(() => !alivePid(lock.pid), 20_000);
    // 补账：按运行编号重取，工作站上的记录按看守留下的「已清空」重算成完整
    const runId = JSON.parse(r.stdout).remote.runId;
    const fetched = cli(m, ['fetch', ...local(m), '--run', runId, '--json']);
    assert.equal(fetched.status, 0, fetched.stderr);
    const refreshed = JSON.parse(fs.readFileSync(path.join(m.repo, JSON.parse(fetched.stdout).runJson), 'utf8'));
    assert.equal(refreshed.cleanup, 'complete');
    assert.equal(refreshed.treeEmptied, true);
    assert.equal(refreshed.usage, 'complete');
    assert.deepEqual(refreshed.usageGaps, []);
    const after = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', '0']);
    assert.equal(after.status, 0, '后代都退出后槽位应放');
  } finally {
    fs.writeFileSync(release, '');
    // 只清本测试的远端命令亲手起的两个后代
    for (const f of [sessFile, grpFile]) { try { const pid = +fs.readFileSync(f, 'utf8'); if (alivePid(pid)) process.kill(pid, 'SIGKILL'); } catch { /* 已不在 */ } }
    fs.rmSync(m.base, { recursive: true, force: true });
  }
});

test('写出「完整」的地方只有三处：代理的 usageVerdict（正常成功有用量、正常成功无用量）与命令行的 notStartedReceipt（确认未启动）', () => {
  const spans = {
    'tools/remote/agent.mjs': [/\nfunction usageVerdict\(/, /\n}\n/],
    'tools/remote/cli.mjs': [/\nconst notStartedReceipt = /, /\n/],
  };
  for (const [file, [startRe, endRe]] of Object.entries(spans)) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const start = source.search(startRe);
    assert.ok(start >= 0, `${file} 里找不到唯一写出「完整」的函数`);
    const end = start + 1 + source.slice(start + 1).search(endRe);
    const hits = [...source.matchAll(/'complete'/g)].map(x => x.index).filter(i => /usage|verdict|receipt/i.test(source.slice(Math.max(0, i - 120), i)))
      .filter(i => !/[!=]==?\s*$/.test(source.slice(Math.max(0, i - 8), i)));   // 比较（=== / !==）是读，不是写
    for (const i of hits) assert.ok(i > start && i < end, `${file} 第 ${source.slice(0, i).split('\n').length} 行在判定函数之外写出了「完整」：完整只能由 usageVerdict 或 notStartedReceipt 写出`);
  }
});

test('端到端：远端命令没有任何产物也照常成功（本机的取回目录照样建好，核验不因目录不存在而失败）', async () => {
  const m = miniRepo();
  try {
    const queue = remoteQueue(m, makeJobWorkspace(m.base));
    const job = enqueueRemote(queue, m, ['node', '-e', `console.log(JSON.stringify({ok:true,exitCode:0,command:'t',error:null,outputs:[],runJson:null,warnings:[],cost:${JSON.stringify(SPENT)}}))`]);
    const done = await queue.runJob(job.id);
    assert.equal(done.status, 'succeeded', String(done.error));
    assert.deepEqual(done.result.outputs, []);
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('仓库命令行把用量放在信封 data.cost 里：运行记录照样带上，能证明用量完整', () => {
  const m = miniRepo();
  try {
    const cmd = `console.log(JSON.stringify({schemaVersion:1,ok:false,exitCode:3,command:'film build',error:{code:'x',message:'x',hint:null},outputs:[],runJson:null,warnings:[],data:{cost:${JSON.stringify({ gpuSeconds: 12, renderedFrames: 3 })}}},null,2));process.exitCode=3;`;
    const r = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', cmd]);
    assert.equal(r.status, 3, r.stderr);
    const record = JSON.parse(fs.readFileSync(path.join(m.repo, JSON.parse(r.stdout).runJson), 'utf8'));
    assert.deepEqual(record.envelope.cost, { gpuSeconds: 12, renderedFrames: 3 });
    assert.deepEqual(record.usageGaps, gapsHere([]), '非零退出但交回了能用的用量：完整');
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('远端命令已经跑完、还没轮到清理时被中断：照样清掉远端这次的工作树，用量照常带回', { skip: process.platform === 'win32' && 'Windows 上无法用信号模拟 Ctrl+C' }, async () => {
  const m = miniRepo();
  const doneFile = path.join(m.base, 'command-done');
  // 机器档案里的 node 换成一个包装：run 这一步代理跑完之后再拖 5 秒才断开，中断落在「跑完、还没清理」之间
  const wrapper = path.join(m.base, 'late-node.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nif [ "$2" = run ]; then ${JSON.stringify(process.execPath)} "$@"; c=$?; sleep 5; exit $c; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
  const machines = path.join(m.base, 'machines.json');
  fs.writeFileSync(machines, JSON.stringify({ machines: { late: { transport: 'local', root: m.remote, node: wrapper } } }));
  try {
    const cmd = `require('fs').writeFileSync(${JSON.stringify(doneFile)}, '1');console.log(JSON.stringify({ok:true,exitCode:0,command:'t',error:null,outputs:[],runJson:null,warnings:[],cost:${JSON.stringify(SPENT)}}))`;
    const run = await startRun(m, cmd, { args: ['late', '--machines', machines] });
    await waitFor(() => fs.existsSync(doneFile) && run.started());
    await new Promise(r => setTimeout(r, 1000));
    run.child.kill('SIGINT');
    assert.equal(await run.closed, 130);
    const env = JSON.parse(run.io.out);
    const record = JSON.parse(fs.readFileSync(path.join(m.repo, env.runJson), 'utf8'));
    assert.deepEqual(record.envelope.cost, SPENT);
    assert.equal(fs.existsSync(path.join(m.remote, 'runs', run.started().remote.runId)), false, '远端工作树留在了工作站上');
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('远端成功出片、产物还没取回时被中断：远端产物原样保留，本机没有半个文件；之后 fetch 取回并全部核对通过；产物被改过时取回失败、不留文件', { skip: process.platform === 'win32' && 'Windows 上无法用信号模拟 Ctrl+C' }, async () => {
  const m = miniRepo();
  const doneFile = path.join(m.base, 'command-done');
  const wrapper = path.join(m.base, 'late-node.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nif [ "$2" = run ]; then ${JSON.stringify(process.execPath)} "$@"; c=$?; sleep 5; exit $c; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
  const machines = path.join(m.base, 'machines.json');
  fs.writeFileSync(machines, JSON.stringify({ machines: { late: { transport: 'local', root: m.remote, node: wrapper } } }));
  try {
    const cmd = "const fs=require('fs');fs.mkdirSync('out/big',{recursive:true});for(let i=0;i<4;i++)fs.writeFileSync('out/big/f'+i+'.bin',Buffer.alloc(1<<20,i+1));" +
      `fs.writeFileSync(${JSON.stringify(doneFile)},'1');console.log(JSON.stringify({ok:true,exitCode:0,command:'t',error:null,outputs:[],runJson:null,warnings:[],cost:${JSON.stringify(SPENT)}}))`;
    const run = await startRun(m, cmd, { args: ['late', '--machines', machines], extra: ['--fetch', 'out/big'] });
    await waitFor(() => fs.existsSync(doneFile) && run.started());
    await new Promise(r => setTimeout(r, 1000));
    run.child.kill('SIGINT');
    assert.equal(await run.closed, 130);
    const runId = run.started().remote.runId;
    const env = JSON.parse(run.io.out);
    assert.equal(env.remote.kept, true, '产物没取回，远端应保留');
    const remoteRun = path.join(m.remote, 'runs', runId);
    assert.deepEqual(fs.readdirSync(path.join(remoteRun, 'out/big')).sort(), ['f0.bin', 'f1.bin', 'f2.bin', 'f3.bin'], '远端产物被删了');
    const dest = path.join(m.repo, 'out/remote/late', runId);
    const localFiles = fs.existsSync(dest) ? fs.readdirSync(dest, { recursive: true }).map(String) : [];
    assert.ok(!localFiles.some(f => f.endsWith('.part')), `本机留了半个文件：${localFiles}`);
    // 之后重新取回：全部取到、逐个核对通过
    const got = cli(m, ['fetch', 'late', '--machines', machines, '--run', runId, '--json']);
    assert.equal(got.status, 0, got.stderr);
    const fetched = JSON.parse(got.stdout).outputs.filter(o => o.kind === 'remote-output');
    assert.equal(fetched.length, 4);
    for (const o of fetched) assert.equal(sha(path.join(m.repo, o.path)), o.sha256);
    // 再来一次：本机删掉一个、远端改掉一个——核对不过，正式文件名上不出现它，也不留 .part
    fs.rmSync(path.join(dest, 'out/big/f2.bin'));
    fs.writeFileSync(path.join(remoteRun, 'out/big/f2.bin'), 'tampered');
    const bad = cli(m, ['fetch', 'late', '--machines', machines, '--run', runId, '--json']);
    assert.equal(bad.status, 1, bad.stderr);
    assert.equal(JSON.parse(bad.stdout).error.code, 'fetch-mismatch');
    assert.equal(fs.existsSync(path.join(dest, 'out/big/f2.bin')), false);
    assert.equal(fs.existsSync(path.join(dest, 'out/big/f2.bin.part')), false);
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

// ── 取回的核对、临时文件与落盘顺序 ──
// 假 ssh / scp：远端就是本机目录。假 ssh 把命令串交给本机 sh；假 scp 去掉「fake:」前缀后在本机复制。
// hook 是插在复制之前的一段 sh（可用 $from、$to），按源路径让这次传输失败，或写一半后挂住
function fakeSshMachine(m, hook = '') {
  const bin = path.join(m.base, 'fake-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nwhile [ "$1" = -o ]; do shift 2; done\nshift\nexec /bin/sh -c "$1"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'scp'), `#!/bin/sh\nfor a in "$@"; do from=$to; to=$a; done\nfrom=\${from#fake:}; to=\${to#fake:}\n${hook}\nmkdir -p "$(dirname "$to")" && exec cp "$from" "$to"\n`, { mode: 0o755 });
  const machines = path.join(m.base, 'machines.json');
  fs.writeFileSync(machines, JSON.stringify({ machines: { fake: { ssh: 'fake', shell: 'posix', root: m.remote, node: process.execPath } } }));
  return { args: ['fake', '--machines', machines], env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } };
}
// 像传到一半的 scp：先往目标写 100 字节、留下标记，等放行文件出现（最多 60 秒）才以失败退出
const scpHang = (marker, release) => `head -c 100 "$from" > "$to"; : > ${JSON.stringify(marker)}; i=0; while [ ! -e ${JSON.stringify(release)} ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done; exit 1`;
const costEnvelope = `console.log(JSON.stringify({ok:true,exitCode:0,command:'t',error:null,outputs:[],runJson:null,warnings:[],cost:${JSON.stringify(SPENT)}}))`;
const relUnder = (root, p) => path.relative(root, p).split(path.sep).join('/');

test('取回中途被中断：内容相同的 a/master.mp4 已取回、根目录 master.mp4 的 scp 已开始写入时，按完整相对路径核对，远端产物原样保留，本机不留半个文件', { skip: process.platform === 'win32' && 'Windows 上无法用信号模拟 Ctrl+C' }, async () => {
  const m = miniRepo();
  const marker = path.join(m.base, 'scp-started');
  const release = path.join(m.base, 'scp-release');
  try {
    const fk = fakeSshMachine(m, `case "$from" in */a/master.mp4) ;; */master.mp4) ${scpHang(marker, release)};; esac`);
    const cmd = "const fs=require('fs');fs.mkdirSync('a',{recursive:true});fs.writeFileSync('a/master.mp4',Buffer.alloc(4096,7));fs.writeFileSync('master.mp4',Buffer.alloc(4096,7));" + costEnvelope;
    const run = await startRun(m, cmd, { args: fk.args, extra: ['--fetch', 'a/master.mp4', '--fetch', 'master.mp4'], env: fk.env });
    await waitFor(() => fs.existsSync(marker) && run.started());
    run.child.kill('SIGINT');
    assert.equal(await run.closed, 130);
    const runId = run.started().remote.runId;
    const env = JSON.parse(run.io.out);
    assert.equal(env.remote.kept, true, '根目录的 master.mp4 没取回，远端应保留');
    assert.ok(fs.existsSync(path.join(m.remote, 'runs', runId, 'master.mp4')), '还没取回的远端产物被删了');
    const dest = path.join(m.repo, 'out/remote/fake', runId);
    assert.equal(fs.existsSync(path.join(dest, 'master.mp4')), false);
    assert.deepEqual(fs.readdirSync(dest, { recursive: true }).map(String).filter(f => f.endsWith('.part')), [], '本机留了半个文件');
    assert.deepEqual(env.outputs.filter(o => o.kind === 'remote-output').map(o => relUnder(dest, path.join(m.repo, o.path))), ['a/master.mp4']);
  } finally {
    fs.writeFileSync(release, '');
    fs.rmSync(m.base, { recursive: true, force: true });
  }
});

test('取回用的临时文件：目标目录里已有同名的 .part 文件时，无论传输失败还是成功都不占用、不删除它，也不留下本次的临时文件', { skip: process.platform === 'win32' && '假 ssh / scp 用 sh 脚本' }, () => {
  const m = miniRepo();
  const mode = path.join(m.base, 'scp-mode');
  try {
    const dest = path.join(m.base, 'dest');
    fs.mkdirSync(path.join(dest, 'out'), { recursive: true });
    const theirs = path.join(dest, 'out', 'm.bin.part');
    fs.writeFileSync(theirs, '别人的文件');
    const fk = fakeSshMachine(m, `if [ -e ${JSON.stringify(mode)} ]; then case "$from" in */out/m.bin) exit 1;; esac; fi`);
    const cmd = "const fs=require('fs');fs.mkdirSync('out',{recursive:true});fs.writeFileSync('out/m.bin',Buffer.alloc(5000,3));" + costEnvelope;
    // 传输失败：原有的 m.bin.part 原封不动，本次建的临时文件已清掉
    fs.writeFileSync(mode, 'fail');
    const failed = cli(m, ['run', ...fk.args, '--no-setup', '--dest', dest, '--fetch', 'out/m.bin', '--json', '--', 'node', '-e', cmd], { env: fk.env });
    assert.equal(failed.status, 1, failed.stderr);
    assert.equal(fs.existsSync(path.join(dest, 'out', 'm.bin')), false);
    assert.equal(fs.existsSync(theirs) && fs.readFileSync(theirs, 'utf8'), '别人的文件', '传输失败时删掉了已有的 m.bin.part');
    assert.deepEqual(fs.readdirSync(path.join(dest, 'out')), ['m.bin.part'], '传输失败后留下了本次的临时文件');
    // 传输成功：正式文件核对通过，原有的 m.bin.part 仍原封不动，不留本次的临时文件
    fs.rmSync(mode);
    const runId = JSON.parse(failed.stdout).remote.runId;
    const ok = cli(m, ['fetch', ...fk.args, '--run', runId, '--json'], { env: fk.env });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(sha(path.join(dest, 'out', 'm.bin')), createHash('sha256').update(Buffer.alloc(5000, 3)).digest('hex'));
    assert.equal(fs.existsSync(theirs) && fs.readFileSync(theirs, 'utf8'), '别人的文件', '已有的 m.bin.part 被占用或删除了');
    assert.deepEqual(fs.readdirSync(path.join(dest, 'out')).sort(), ['m.bin', 'm.bin.part'], '留下了本次的临时文件');
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('补账取回：本机缺运行记录、工作站还留着产物时，先把带用量的运行记录原子写盘再取回；scp 失败或超窗终止时记录照样在且可结算', { skip: process.platform === 'win32' && '假 ssh / scp 用 sh 脚本' }, async () => {
  const m = miniRepo();
  const marker = path.join(m.base, 'scp-started');
  const release = path.join(m.base, 'scp-release');
  const mode = path.join(m.base, 'scp-mode');
  try {
    const fk = fakeSshMachine(m, `if [ -e ${JSON.stringify(mode)} ]; then case "$from" in */out/r.bin) if [ "$(cat ${JSON.stringify(mode)})" = fail ]; then exit 1; fi; ${scpHang(marker, release)};; esac; fi`);
    const cmd = "const fs=require('fs');fs.mkdirSync('out',{recursive:true});fs.writeFileSync('out/r.bin',Buffer.alloc(3000,5));" + costEnvelope;
    const r = cli(m, ['run', ...fk.args, '--no-setup', '--keep', '--fetch', 'out/r.bin', '--json', '--', 'node', '-e', cmd], { env: fk.env });
    assert.equal(r.status, 0, r.stderr);
    const runId = JSON.parse(r.stdout).remote.runId;
    const recordFile = path.join(m.repo, JSON.parse(r.stdout).runJson);
    const remoteRecordFile = path.join(m.remote, 'runs', `${runId}.json`);
    const dest = path.join(m.repo, 'out/remote/fake', runId);
    const reset = () => { fs.rmSync(recordFile, { force: true }); fs.rmSync(dest, { recursive: true, force: true }); fs.rmSync(marker, { force: true }); };
    const fetchArgs = [path.join(m.repo, 'tools/remote/cli.mjs'), 'fetch', ...fk.args, '--run', runId, '--json'];
    // scp 失败：运行记录（带用量）照样在盘上，核验清单里没有这个产物，取回报失败
    reset();
    fs.writeFileSync(mode, 'fail');
    const failed = spawnSync(process.execPath, fetchArgs, { cwd: m.repo, env: fk.env, encoding: 'utf8', timeout: 120_000 });
    assert.equal(failed.status, 1, failed.stderr);
    assert.ok(fs.existsSync(recordFile), 'scp 失败时用量记录没有落盘');
    const rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.deepEqual(rec.envelope.cost, SPENT);
    assert.deepEqual(rec.fetched, []);
    assert.equal(rec.fetchProblems.length, 1);
    assert.equal(fs.existsSync(path.join(dest, 'out/r.bin')), false);
    // 模拟自动补账（远端是完整用量记录，但 scp 失败）：recoverCost 照样拿回并结算用量
    const remoteComplete = { ...JSON.parse(fs.readFileSync(remoteRecordFile, 'utf8')), usage: 'complete', usageGaps: [] };
    fs.writeFileSync(remoteRecordFile, JSON.stringify(remoteComplete, null, 2) + '\n');
    reset();
    const handler = createRemoteJobHandler({ cliPath: path.join(m.repo, 'tools/remote/cli.mjs'), cwd: m.repo, env: fk.env, machinesFile: fk.args[2] });
    const recovered = handler.recoverCost({ kind: 'remote-run-record', machine: 'fake', commit: m.head, runId, manifestPath: recordFile }, {});
    assert.equal(recovered?.gpuSeconds, SPENT.gpuSeconds, 'scp 失败时自动补账也应拿到完整用量');
    assert.equal(recovered?.tokensByTier?.sonnet, SPENT.tokensByTier.sonnet);
    // scp 写到一半挂住并被补账窗口 SIGTERM 终止：盘上已有带用量的记录，且不留本次的临时文件
    reset();
    fs.writeFileSync(mode, 'hang');
    const child = spawn(process.execPath, fetchArgs, { cwd: m.repo, env: fk.env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.resume();
    child.stderr.resume();
    const closed = new Promise(res => child.on('close', res));
    await waitFor(() => fs.existsSync(marker));
    assert.ok(fs.existsSync(recordFile), 'scp 还在传时用量记录应已落盘');
    assert.deepEqual(JSON.parse(fs.readFileSync(recordFile, 'utf8')).envelope.cost, SPENT);
    const tTerm = Date.now();
    child.kill('SIGTERM');
    assert.equal(await closed, 143);
    assert.ok(Date.now() - tTerm < 5000, 'scp 挂住时终止 fetch 不应长时间卡住');
    assert.deepEqual(fs.existsSync(dest) ? fs.readdirSync(dest, { recursive: true }).map(String).filter(f => f.endsWith('.part')) : [], [], '终止 fetch 后留下了半个临时文件');
    assert.deepEqual(JSON.parse(fs.readFileSync(recordFile, 'utf8')).envelope.cost, SPENT);
    // 传输恢复：取回并补写核验清单
    fs.rmSync(mode);
    const ok = spawnSync(process.execPath, fetchArgs, { cwd: m.repo, env: fk.env, encoding: 'utf8', timeout: 120_000 });
    assert.equal(ok.status, 0, ok.stderr);
    const done = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.deepEqual(done.fetched.map(o => relUnder(dest, path.join(m.repo, o.path))), ['out/r.bin']);
    assert.deepEqual(done.fetchProblems, []);
    assert.deepEqual(done.envelope.cost, SPENT);
  } finally {
    fs.writeFileSync(release, '');
    fs.rmSync(m.base, { recursive: true, force: true });
  }
});

test('remote fetch：远端工作树已清理、本机产物被移走时，保留用量记录，outputs 只列本轮核对通过且在盘上的文件，以取回失败退出', () => {
  const m = miniRepo();
  try {
    const r = cli(m, ['run', ...local(m), '--no-setup', '--fetch', 'out/a.txt', '--json', '--', 'node', '-e', WRITE]);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    const recordFile = path.join(m.repo, j.runJson);
    const remoteRecordFile = path.join(m.remote, 'runs', `${j.remote.runId}.json`);
    // 显式标成完整用量，确保即使走「仅盘上缺件」触发路径也能检出缺件而不沿用旧 fetched
    for (const p of [recordFile, remoteRecordFile]) {
      const rec = JSON.parse(fs.readFileSync(p, 'utf8'));
      fs.writeFileSync(p, JSON.stringify({ ...rec, usage: 'complete', usageGaps: [] }, null, 2) + '\n');
    }
    const before = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    const gone = j.outputs.find(o => o.path.endsWith('out/a.txt'));
    const kept = j.outputs.find(o => o.path.endsWith('sub/b.bin'));
    fs.rmSync(path.join(m.repo, gone.path));
    for (let round = 0; round < 2; round++) {
      const f = cli(m, ['fetch', ...local(m), '--run', j.remote.runId, '--json']);
      assert.equal(f.status, 1, f.stdout);
      const fj = JSON.parse(f.stdout);
      assert.equal(fj.error.code, 'fetch-mismatch');
      assert.deepEqual(fj.outputs.filter(o => o.kind === 'remote-output').map(o => o.path), [kept.path]);
      for (const o of fj.outputs) assert.equal(sha(path.join(m.repo, o.path)), o.sha256, `${o.path} 不在盘上或内容不符`);
      const after = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
      assert.equal(after.runId, before.runId);
      assert.equal(after.usage, 'complete', '已取回的完整用量记录应保留');
      assert.deepEqual(after.envelope, before.envelope, '用量记录应保留');
      assert.deepEqual(after.fetched.map(o => o.path), [kept.path]);
      assert.equal(after.fetchProblems.length, 1);
    }
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('端到端：命令退出码 0 但信封声明 data.costGap（例如走守护进程或运行时缺逐帧计量）时，必须标不完整进待补账，绝不按零结算', async () => {
  const m = miniRepo();
  try {
    const gapEnv = JSON.stringify({
      schemaVersion: 1, ok: true, exitCode: 0, command: 'film stills', error: null, outputs: [], runJson: null, warnings: [],
      data: { costGap: 'offscreen-daemon' },
    });
    const r = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', `process.stdout.write(${JSON.stringify(gapEnv)} + '\\n')`]);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    const rec = JSON.parse(fs.readFileSync(path.join(m.repo, j.runJson), 'utf8'));
    assert.equal(rec.usage, 'incomplete', '带 costGap 的成功命令不得标 complete');
    assert.deepEqual(rec.usageGaps, gapsHere(['no-cost', 'cost-gap:offscreen-daemon']));
    assert.equal(rec.envelope.cost, undefined);
    assert.equal(rec.envelope.costGap, 'offscreen-daemon');
    assert.equal(j.remote.usage, 'incomplete');
    assert.deepEqual(j.remote.usageGaps, gapsHere(['no-cost', 'cost-gap:offscreen-daemon']));

    // 经作业系统派发：虽退出 0，但因 costGap 标不完整 → 必须进待补账、不写假完整账本行
    const queue = remoteQueue(m, makeJobWorkspace(m.base));
    const job = enqueueRemote(queue, m, ['node', '-e', `process.stdout.write(${JSON.stringify(gapEnv)} + '\\n')`]);
    const done = await queue.runJob(job.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(queue.readLedger().filter(row => row.jobId === job.id).length, 0, '带 costGap 的轮次不得按假完整写账本');
    const pending = terminalOf(queue, job.id).pendingSettlement;
    assert.ok(pending, '必须进待补账');
    assert.ok(pending.recover.usageGaps.includes('cost-gap:offscreen-daemon'), JSON.stringify(pending.recover.usageGaps));

    // 对照：op=record 在 tree-empty 刷新后仍保留 costGap，不得把带 costGap 的记录误翻成 complete
    const remoteRecPath = path.join(m.remote, 'runs', `${j.remote.runId}.json`);
    const stale = JSON.parse(fs.readFileSync(remoteRecPath, 'utf8'));
    fs.writeFileSync(remoteRecPath, JSON.stringify({ ...stale, cleanup: 'tree-alive', tree: 'tracked', usage: 'incomplete', usageGaps: ['no-cost', 'cost-gap:offscreen-daemon', 'cleanup-tree-alive'] }, null, 2) + '\n');
    fs.writeFileSync(path.join(m.remote, 'runs', `${j.remote.runId}.tree-empty`), '1');
    const fetched = cli(m, ['fetch', ...local(m), '--run', j.remote.runId, '--json']);
    assert.equal(fetched.status, 0, fetched.stderr);
    const refreshed = JSON.parse(fs.readFileSync(remoteRecPath, 'utf8'));
    assert.equal(refreshed.cleanup, 'complete');
    assert.equal(refreshed.usage, 'incomplete', 'tree-empty 刷新不得吞掉 costGap');
    assert.deepEqual(refreshed.usageGaps, ['no-cost', 'cost-gap:offscreen-daemon']);
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('端到端：命令回报 data.cost（含 0 显卡秒的缓存复用与非零显卡秒）时，经作业系统正确写入账本 gpuSeconds 与 renderedFrames', async () => {
  const m = miniRepo();
  try {
    const queue = remoteQueue(m, makeJobWorkspace(m.base));
    const emit = cost => `process.stdout.write(${JSON.stringify(JSON.stringify({
      schemaVersion: 1, ok: true, exitCode: 0, command: 'film build', error: null, outputs: [], runJson: null, warnings: [],
      data: { cost },
    }))} + '\\n')`;
    const jobSpent = enqueueRemote(queue, m, ['node', '-e', emit({ gpuSeconds: 2.345, renderedFrames: 12 })]);
    const doneSpent = await queue.runJob(jobSpent.id);
    assert.equal(doneSpent.status, 'succeeded');
    const rowSpent = queue.readLedger().find(row => row.jobId === jobSpent.id);
    // 在 macOS/Windows（tree: untracked）下 agent 标 cleanup-untracked 会进待补账；验证远端运行记录里的 cost 完整透传
    if (process.platform === 'linux') {
      assert.ok(rowSpent, 'Linux 下应直接结算进账本');
      assert.equal(rowSpent.gpuSeconds, 2.345);
      assert.equal(rowSpent.renderedFrames, 12);
    } else {
      const p = terminalOf(queue, jobSpent.id).pendingSettlement;
      assert.equal(p?.received?.gpuSeconds, 2.345);
      assert.equal(p?.received?.renderedFrames, 12);
    }
    const jobCached = enqueueRemote(queue, m, ['node', '-e', emit({ gpuSeconds: 0, renderedFrames: 0 })]);
    await queue.runJob(jobCached.id);
    if (process.platform === 'linux') {
      const rowCached = queue.readLedger().find(row => row.jobId === jobCached.id);
      assert.equal(rowCached.gpuSeconds, 0);
      assert.equal(rowCached.renderedFrames, 0);
      assert.equal(rowCached.gpuKnown, true);
    } else {
      const p = terminalOf(queue, jobCached.id).pendingSettlement;
      assert.equal(p?.received?.gpuSeconds, 0);
      assert.equal(p?.received?.renderedFrames, 0);
    }
    // 跨平台直验作业账本结算（含正常非零、缓存复用报 0、以及带 cost-gap 标 incomplete 进待补账）
    const cases = [
      { usage: 'complete', usageGaps: [], cost: { gpuSeconds: 2.345, renderedFrames: 12 }, expectLedger: true },
      { usage: 'complete', usageGaps: [], cost: { gpuSeconds: 0, renderedFrames: 0 }, expectLedger: true },
      { usage: 'incomplete', usageGaps: ['no-cost', 'cost-gap:render-daemon'], cost: null, expectLedger: false },
    ];
    for (const c of cases) {
      const rq = runnerQueue(fs.mkdtempSync(path.join(m.base, 'rq-')), async (_args, o) => {
        o.onRunRecord?.({ runId: CUR });
        return {
          ok: true, exitCode: 0, sha: RSHA, runId: CUR,
          remote: { runId: CUR, usage: c.usage, usageGaps: c.usageGaps },
          manifest: {
            schemaVersion: 1, runId: CUR, sha: RSHA, exitCode: 0, files: [], usage: c.usage, usageGaps: c.usageGaps,
            envelope: { ok: true, exitCode: 0, ...(c.cost ? { cost: c.cost } : { costGap: 'render-daemon' }) },
          },
        };
      });
      const rj = runnerJob(rq);
      await rq.runJob(rj.id);
      const rows = rq.readLedger().filter(row => row.jobId === rj.id);
      if (c.expectLedger) {
        assert.equal(rows.length, 1);
        assert.equal(rows[0].gpuSeconds, c.cost.gpuSeconds);
        assert.equal(rows[0].renderedFrames, c.cost.renderedFrames);
        assert.equal(rows[0].gpuKnown, true);
      } else {
        assert.equal(rows.length, 0, '带 cost-gap 不得写账本');
        assert.deepEqual(terminalOf(rq, rj.id).pendingSettlement.recover.usageGaps, ['no-cost', 'cost-gap:render-daemon']);
      }
    }
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('端到端（stdout 超 1 MiB 截断与独立定长回执）：截断且无回执必进待补账；有回执即使信封截断仍精确入账；渲染命令缺回执或未定稿必进待补账', async () => {
  const m = miniRepo();
  try {
    // 1) 8,000 张静帧产物（同 core/foundation/cli.mjs 的缩进 JSON，约 1.6 MiB）撑爆 stdout 尾部 1 MiB，截断 JSON 信封且没有写独立回执 → 即使退出 0 也绝不能判 complete
    const bigNoReceipt = `const outs = Array.from({length: 8000}, (_, i) => ({path: 'films/demo/out/stills/f' + String(i).padStart(6, '0') + '.png', sha256: 'a'.repeat(64), kind: 'still'}));
      process.stdout.write(JSON.stringify({schemaVersion:1,ok:true,exitCode:0,command:'offscreen stills',error:null,outputs:outs,runJson:null,warnings:[],data:{cost:{gpuSeconds:4.5,renderedFrames:8000}}}, null, 2) + '\\n');`;
    const rTrunc = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', bigNoReceipt]);
    assert.equal(rTrunc.status, 1, `stdout 截断且无独立产物清单必须返回取回失败：${rTrunc.stdout}`);
    const jTrunc = JSON.parse(rTrunc.stdout);
    assert.equal(jTrunc.error?.code, 'fetch-mismatch');
    const recTrunc = JSON.parse(fs.readFileSync(path.join(m.repo, jTrunc.runJson), 'utf8'));
    assert.equal(recTrunc.stdoutTruncated, true);
    assert.equal(recTrunc.outputsUnverifiable, true, '截断且无清单必须标 outputsUnverifiable');
    assert.equal(fs.existsSync(path.join(m.remote, 'runs', jTrunc.remote.runId)), true, '截断且无清单不得删除远端工作树');
    assert.equal(recTrunc.usage, 'incomplete', 'stdout 尾部截断导致信封丢失时不得标 complete');
    assert.deepEqual(recTrunc.usageGaps, gapsHere(['no-cost', 'cost-gap:envelope-truncated']));

    // 2) 同样的 8,000 张静帧撑爆 stdout 截断信封，写了独立定长计量回执（BEIMING_USAGE_RECEIPT）但缺少独立产物清单（BEIMING_OUTPUTS_MANIFEST）：
    //    绝不能把截断后的空清单当成 allFetched=true 删掉工作树！必须返回取回失败（exit 1）并保留远端工作树，同时保全已核验的 usageReceipt.cost
    const bigWithReceiptNoManifest = `const fs = require('fs');
      const rPath = process.env.BEIMING_USAGE_RECEIPT;
      if (!rPath) throw new Error('missing BEIMING_USAGE_RECEIPT');
      fs.mkdirSync('out/stills', { recursive: true });
      fs.writeFileSync('out/stills/f000000.png', 'png-data-0');
      fs.writeFileSync(rPath, JSON.stringify({schemaVersion:1,command:'offscreen stills',metered:true,final:true,cost:{gpuSeconds:4.5,renderedFrames:8000}}) + '\\n');
      const outs = Array.from({length: 8000}, (_, i) => ({path: 'out/stills/f' + String(i).padStart(6, '0') + '.png', sha256: 'a'.repeat(64), kind: 'still'}));
      process.stdout.write(JSON.stringify({schemaVersion:1,ok:true,exitCode:0,command:'offscreen stills',error:null,outputs:outs,runJson:null,warnings:[],data:{cost:{gpuSeconds:4.5,renderedFrames:8000}}}, null, 2) + '\\n');`;
    const rUnverif = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', bigWithReceiptNoManifest]);
    assert.equal(rUnverif.status, 1, `信封截断且无独立产物清单必须返回取回失败而非 0：${rUnverif.stdout}`);
    const jUnverif = JSON.parse(rUnverif.stdout);
    assert.equal(jUnverif.error?.code, 'fetch-mismatch');
    const recUnverif = JSON.parse(fs.readFileSync(path.join(m.repo, jUnverif.runJson), 'utf8'));
    assert.equal(recUnverif.stdoutTruncated, true);
    assert.equal(recUnverif.outputsUnverifiable, true, '必须标记 outputsUnverifiable');
    assert.equal(fs.existsSync(path.join(m.remote, 'runs', jUnverif.remote.runId)), true, '产物清单不可核验时绝不得删除远端工作树！');
    assert.equal(fs.existsSync(path.join(m.remote, 'runs', jUnverif.remote.runId, 'out/stills/f000000.png')), true, '远端工作树中的静帧必须保留');
    assert.deepEqual(recUnverif.usageReceipt?.cost, { gpuSeconds: 4.5, renderedFrames: 8000 });
    assert.deepEqual(recUnverif.usageGaps, gapsHere([]), `带有效定长回执不应再因信封截断报 no-cost：${JSON.stringify(recUnverif.usageGaps)}`);

    // 2b) 同样 8,000 项撑爆 stdout 截断信封，同时持久化独立完整产物清单（BEIMING_OUTPUTS_MANIFEST）→ 完整取回并校验产物，精确结算并清理工作树
    const bigWithReceiptAndManifest = `const fs = require('fs');
      const rPath = process.env.BEIMING_USAGE_RECEIPT;
      const oPath = process.env.BEIMING_OUTPUTS_MANIFEST;
      if (!rPath) throw new Error('missing BEIMING_USAGE_RECEIPT');
      if (!oPath) throw new Error('missing BEIMING_OUTPUTS_MANIFEST');
      fs.mkdirSync('out/stills', { recursive: true });
      fs.writeFileSync('out/stills/f000000.png', 'verified-still-0');
      fs.writeFileSync('out/stills/f000001.png', 'verified-still-1');
      fs.writeFileSync(rPath, JSON.stringify({schemaVersion:1,command:'offscreen stills',metered:true,final:true,cost:{gpuSeconds:4.5,renderedFrames:8000}}) + '\\n');
      fs.writeFileSync(oPath, JSON.stringify({schemaVersion:1,command:'offscreen stills',exitCode:0,ok:true,outputs:[{path:'out/stills/f000000.png',kind:'still'},{path:'out/stills/f000001.png',kind:'still'}]}) + '\\n');
      const outs = Array.from({length: 8000}, (_, i) => ({path: 'out/stills/f' + String(i).padStart(6, '0') + '.png', sha256: 'a'.repeat(64), kind: 'still'}));
      process.stdout.write(JSON.stringify({schemaVersion:1,ok:true,exitCode:0,command:'offscreen stills',error:null,outputs:outs,runJson:null,warnings:[],data:{cost:{gpuSeconds:4.5,renderedFrames:8000}}}, null, 2) + '\\n');`;
    const rWith = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', bigWithReceiptAndManifest]);
    assert.equal(rWith.status, 0, rWith.stderr);
    const jWith = JSON.parse(rWith.stdout);
    const recWith = JSON.parse(fs.readFileSync(path.join(m.repo, jWith.runJson), 'utf8'));
    assert.equal(recWith.stdoutTruncated, true);
    assert.equal(recWith.outputsUnverifiable, undefined);
    assert.equal(recWith.files.length, 2, '应从独立产物清单完整收集并核验 2 个文件');
    assert.equal(fs.existsSync(path.join(m.remote, 'runs', jWith.remote.runId)), false, '产物全部核验取回后才删除远端工作树');
    assert.deepEqual(recWith.usageReceipt?.cost, { gpuSeconds: 4.5, renderedFrames: 8000 });
    assert.deepEqual(recWith.usageGaps, gapsHere([]), `带有效定长回执不应报 no-cost：${JSON.stringify(recWith.usageGaps)}`);
    // 跨平台直验作业账本能从 usageReceipt.cost 提取真实显卡秒并完成结算（即使 manifest.envelope 为 null）
    const rq = runnerQueue(fs.mkdtempSync(path.join(m.base, 'rq-rcpt-')), async (_args, o) => {
      o.onRunRecord?.({ runId: CUR });
      return {
        ok: true, exitCode: 0, sha: RSHA, runId: CUR,
        remote: { runId: CUR, usage: 'complete', usageGaps: [] },
        manifest: {
          schemaVersion: 1, runId: CUR, sha: RSHA, exitCode: 0, files: [], usage: 'complete', usageGaps: [],
          envelope: null, stdoutTruncated: true,
          usageReceipt: { fromFile: true, final: true, command: 'offscreen stills', cost: { gpuSeconds: 4.5, renderedFrames: 8000 } },
        },
      };
    });
    const rj = runnerJob(rq);
    await rq.runJob(rj.id);
    const rRows = rq.readLedger().filter(row => row.jobId === rj.id);
    assert.equal(rRows.length, 1);
    assert.equal(rRows[0].gpuSeconds, 4.5);
    assert.equal(rRows[0].renderedFrames, 8000);

    // 3) 已知渲染入口退出 0 但没有写独立回执（即使 stdout 带 data.cost！）→ 绝不得判 complete，必须标 receipt-missing 进待补账且在 partialCost 保留 stdout 证据
    const stubDir = path.join(m.repo, 'engine', 'offscreen');
    fs.mkdirSync(stubDir, { recursive: true });
    fs.writeFileSync(path.join(stubDir, 'cli.mjs'), "console.log(JSON.stringify({schemaVersion:1,ok:true,exitCode:0,command:'offscreen',error:null,outputs:[],runJson:null,warnings:[],data:{cost:{gpuSeconds:2.5,renderedFrames:12}}}));\n");
    spawnSync('git', ['add', 'engine/offscreen/cli.mjs'], { cwd: m.repo });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'stub offscreen'], { cwd: m.repo });
    const rMissingWithStdoutCost = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', 'engine/offscreen/cli.mjs', 'render', 'work.mjs', '--json']);
    assert.equal(rMissingWithStdoutCost.status, 0, rMissingWithStdoutCost.stderr);
    const recMissing = JSON.parse(fs.readFileSync(path.join(m.repo, JSON.parse(rMissingWithStdoutCost.stdout).runJson), 'utf8'));
    assert.equal(recMissing.usage, 'incomplete', '已知渲染入口缺独立回执时即使 stdout 带 data.cost 也绝不得判 complete');
    assert.deepEqual(recMissing.usageGaps, gapsHere(['no-cost', 'cost-gap:receipt-missing']));
    assert.deepEqual(recMissing.usageReceipt?.partialCost, { gpuSeconds: 2.5, renderedFrames: 12 }, 'stdout 里的 cost 应作为待补账证据保留在 partialCost');

    // 3b) op=record 升级 tree-alive 旧记录时，同样强制校验渲染入口必须有有效定稿回执，不得用 stdout envelope.cost 绕过直接升级为 complete
    const oldId = JSON.parse(rMissingWithStdoutCost.stdout).remote.runId;
    const oldRemotePath = path.join(m.remote, 'runs', `${oldId}.json`);
    const oldLocalPath = path.join(m.repo, JSON.parse(rMissingWithStdoutCost.stdout).runJson);
    const oldTreeEmpty = path.join(m.remote, 'runs', `${oldId}.tree-empty`);
    const oldRec = JSON.parse(fs.readFileSync(oldRemotePath, 'utf8'));
    const fakeTreeAlive = { ...oldRec, cleanup: 'tree-alive', tree: 'tracked', usage: 'incomplete', usageGaps: ['cleanup-tree-alive'] };
    fs.writeFileSync(oldRemotePath, JSON.stringify(fakeTreeAlive, null, 2) + '\n');
    fs.writeFileSync(oldLocalPath, JSON.stringify(fakeTreeAlive, null, 2) + '\n');
    fs.writeFileSync(oldTreeEmpty, '1');
    const rReplay = cli(m, ['fetch', ...local(m), '--run', oldId, '--json']);
    assert.equal(rReplay.status, 0, rReplay.stderr);
    const replayed = JSON.parse(fs.readFileSync(oldRemotePath, 'utf8'));
    assert.equal(replayed.cleanup, 'complete');
    assert.equal(replayed.usage, 'incomplete', 'op=record 升级渲染入口缺回执记录时仍不得判 complete');
    assert.ok(replayed.usageGaps.includes('cost-gap:receipt-missing'), JSON.stringify(replayed.usageGaps));

    // 4) 渲染命令写了 final:false 未定稿回执就退出 0 → 必须标 receipt-not-final 进待补账
    const unfinalCmd = `require('fs').writeFileSync(process.env.BEIMING_USAGE_RECEIPT, JSON.stringify({schemaVersion:1,command:'offscreen render',metered:true,final:false}) + '\\n');`;
    const rUnfinal = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', unfinalCmd]);
    assert.equal(rUnfinal.status, 0, rUnfinal.stderr);
    const recUnfinal = JSON.parse(fs.readFileSync(path.join(m.repo, JSON.parse(rUnfinal.stdout).runJson), 'utf8'));
    assert.equal(recUnfinal.usage, 'incomplete');
    assert.deepEqual(recUnfinal.usageGaps, gapsHere(['no-cost', 'cost-gap:receipt-not-final']));
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('端到端（真实渲染入口失测保全 + 远端清树 + 仅补远端记录由队列主动重取只结算一次）与（直接渲染器取消）与（并发 record 锁安全）', async () => {
  const m = miniRepo();
  try {
    // 1) 真实渲染入口（engine/offscreen/cli.mjs render）产出部分批次定稿 + 另一批次失测（usage-not-final）→
    //    工作树被清理，待补账保全 partialCost 与 usageRecords；之后「只补齐远端记录、不动本机记录」，
    //    重载队列主动调 remote fetch 取回补齐的记录，且同一轮严格只结算一次
    const partialRecords = [
      { source: 'work/stills-0.run.json', status: 'final', gpuSeconds: 1.5, renderedFrames: 3 },
      { source: 'work/stills-1.run.json', status: 'gap', gap: 'usage-not-final' },
    ];
    const stubDir = path.join(m.repo, 'engine', 'offscreen');
    fs.mkdirSync(stubDir, { recursive: true });
    fs.writeFileSync(path.join(stubDir, 'cli.mjs'), `import fs from 'node:fs';
const rPath = process.env.BEIMING_USAGE_RECEIPT;
const recs = ${JSON.stringify(partialRecords)};
if (rPath) fs.writeFileSync(rPath, JSON.stringify({schemaVersion:1,command:'offscreen render',metered:true,final:true,costGap:'usage-not-final',partialCost:{gpuSeconds:1.5,renderedFrames:3},usageRecords:recs}) + '\\n');
process.stdout.write(JSON.stringify({schemaVersion:1,ok:false,exitCode:1,command:'offscreen render',error:{code:'step-failed',message:'batch 1 killed',hint:null},outputs:[],runJson:null,warnings:[],data:{costGap:'usage-not-final',partialCost:{gpuSeconds:1.5,renderedFrames:3},usageRecords:recs}}) + '\\n');
process.exit(1);
`);
    spawnSync('git', ['add', 'engine/offscreen/cli.mjs'], { cwd: m.repo });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'stub offscreen partial'], { cwd: m.repo });
    m.head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: m.repo, encoding: 'utf8' }).stdout.trim();

    const ws = makeJobWorkspace(m.base);
    const q1 = remoteQueue(m, ws);
    const job1 = enqueueRemote(q1, m, ['node', 'engine/offscreen/cli.mjs', 'render', 'work.mjs', '--json']);
    const done1 = await q1.runJob(job1.id);
    assert.equal(done1.status, 'failed');
    assert.equal(q1.readLedger().filter(r => r.jobId === job1.id).length, 0, '有失测批次时整轮不得直接结算');
    const pending = terminalOf(q1, job1.id).pendingSettlement;
    assert.ok(pending, '必须进待补账');
    assert.deepEqual(pending.recover.partialCost, { gpuSeconds: 1.5, renderedFrames: 3 }, `待补账必须保全已核实批次小计：${JSON.stringify(pending.recover)}`);
    assert.deepEqual(pending.recover.usageRecords, partialRecords, '待补账必须保全逐批证据');
    const runId = pending.recover.runId;
    assert.equal(fs.existsSync(path.join(m.remote, 'runs', runId)), false, '远端工作树应已清理');
    const savedRec = JSON.parse(fs.readFileSync(pending.recover.manifestPath, 'utf8'));
    assert.deepEqual(savedRec.usageReceipt?.partialCost, { gpuSeconds: 1.5, renderedFrames: 3 });
    assert.deepEqual(savedRec.usageReceipt?.usageRecords, partialRecords);
    // 只补齐工作站上的远端记录（绝不手改本机 manifestPath！），验证队列能主动触发 remote fetch 重取并结算一次
    const reconciledRemote = {
      ...savedRec,
      cleanup: 'complete',
      tree: 'tracked',
      usage: 'complete',
      usageGaps: [],
      envelope: { ...savedRec.envelope, cost: { gpuSeconds: 3.5, renderedFrames: 6 }, costGap: undefined },
      usageReceipt: { ...savedRec.usageReceipt, fromFile: true, final: true, cost: { gpuSeconds: 3.5, renderedFrames: 6 }, costGap: undefined },
    };
    fs.writeFileSync(path.join(m.remote, 'runs', `${runId}.json`), JSON.stringify(reconciledRemote, null, 2) + '\n');
    const q2 = remoteQueue(m, ws);
    // 队列启动时后台触发异步补账（remote fetch），等待补账落盘
    await waitFor(() => q2.readLedger().filter(r => r.jobId === job1.id).length === 1, 15000);
    const rowsAfter1 = q2.readLedger().filter(r => r.jobId === job1.id);
    assert.equal(rowsAfter1.length, 1, '队列主动重取后应为该轮写入唯一一条账本结算');
    assert.equal(rowsAfter1[0].gpuSeconds, 3.5);
    assert.equal(rowsAfter1[0].renderedFrames, 6);
    assert.equal(terminalOf(q2, job1.id).pendingSettlement, undefined, '补齐结算后应清掉 pendingSettlement');
    const q3 = remoteQueue(m, ws);
    assert.equal(q3.readLedger().filter(r => r.jobId === job1.id).length, 1, '重复加载不得对同一轮重复结算');

    // 2) 直接调用渲染器收到中断信号（SIGINT）后写定稿回执与信号信封：远端清树前完整保全已定稿用量
    if (process.platform !== 'win32') {
      const readyFlag = path.join(m.base, 'cancel-ready');
      const cancelScript = `const fs = require('fs');
        process.on('SIGINT', () => {
          const cost = { gpuSeconds: 1.25, renderedFrames: 3 };
          if (process.env.BEIMING_USAGE_RECEIPT) fs.writeFileSync(process.env.BEIMING_USAGE_RECEIPT, JSON.stringify({schemaVersion:1,command:'offscreen render',metered:true,final:true,cost}) + '\\n');
          process.stdout.write(JSON.stringify({schemaVersion:1,ok:false,exitCode:130,command:'offscreen',error:{code:'signal.sigint',message:'stopped',hint:null},outputs:[],runJson:null,warnings:[],data:{cost}}) + '\\n');
          process.exit(130);
        });
        fs.writeFileSync(${JSON.stringify(readyFlag)}, '1');
        setInterval(() => {}, 1000);`;
      const run = await startRun(m, cancelScript);
      try {
        await waitFor(() => fs.existsSync(readyFlag) && run.started());
        run.child.kill('SIGINT');
        const codeCancel = await run.closed;
        assert.equal(codeCancel, 130, run.io.err);
        const cancelEnv = JSON.parse(run.io.out);
        const cancelRec = JSON.parse(fs.readFileSync(path.join(m.repo, cancelEnv.runJson), 'utf8'));
        assert.equal(fs.existsSync(path.join(m.remote, 'runs', cancelEnv.remote.runId)), false, '取消后远端工作树应已删除');
        assert.deepEqual(cancelRec.usageReceipt?.cost, { gpuSeconds: 1.25, renderedFrames: 3 }, '取消后远端记录必须保全已定稿用量');
        assert.deepEqual(cancelRec.envelope?.cost, { gpuSeconds: 1.25, renderedFrames: 3 });
      } finally {
        try { run.child.kill('SIGKILL'); } catch { /* 已退出：忽略 */ }
      }
    }

    // 3) 并发 op=record 刷新（Linux / macOS 均打到工作站代理）：同步置本机记录为待取回状态，独占临时文件不冲突，且旧快照绝不得覆盖更新的 complete 记录
    const baseRun = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', 'process.exit(0)']);
    assert.equal(baseRun.status, 0, baseRun.stderr);
    const baseJson = JSON.parse(baseRun.stdout);
    const baseId = baseJson.remote.runId;
    const remoteRecPath = path.join(m.remote, 'runs', `${baseId}.json`);
    const localRecPath = path.join(m.repo, baseJson.runJson);
    const treeEmptyPath = path.join(m.remote, 'runs', `${baseId}.tree-empty`);
    const baseRec = JSON.parse(fs.readFileSync(remoteRecPath, 'utf8'));
    const pendingState = { ...baseRec, cleanup: 'tree-alive', tree: 'tracked', usage: 'incomplete', usageGaps: ['cleanup-tree-alive'] };
    fs.writeFileSync(remoteRecPath, JSON.stringify(pendingState, null, 2) + '\n');
    fs.writeFileSync(localRecPath, JSON.stringify(pendingState, null, 2) + '\n');
    fs.writeFileSync(treeEmptyPath, '1');
    const conc = await Promise.all(Array.from({ length: 4 }, () => new Promise(resolve => {
      const c = spawn(process.execPath, [path.join(m.repo, 'tools/remote/cli.mjs'), 'fetch', ...local(m), '--run', baseId, '--json'], { cwd: m.repo, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      c.stdout.on('data', d => { out += d; });
      c.stderr.on('data', d => { err += d; });
      c.on('close', code => resolve({ code, out, err }));
    })));
    for (const r of conc) assert.equal(r.code, 0, r.err || r.out);
    const afterConc = JSON.parse(fs.readFileSync(remoteRecPath, 'utf8'));
    assert.equal(afterConc.cleanup, 'complete');
    assert.equal(afterConc.usage, 'complete');
    assert.deepEqual(fs.readdirSync(path.join(m.remote, 'runs')).filter(f => f.includes('.tmp')), [], '不应残留临时文件');
    // 已有更新的完整记录 + 残留 .tree-empty 标记：把本机记录标成 incomplete 强制穿透到工作站，验证代理绝不覆盖更新的 complete 记录
    const newerComplete = { ...afterConc, usage: 'complete', usageGaps: [], usageReceipt: { fromFile: true, final: true, cost: { gpuSeconds: 9.9, renderedFrames: 20 } } };
    fs.writeFileSync(remoteRecPath, JSON.stringify(newerComplete, null, 2) + '\n');
    fs.writeFileSync(localRecPath, JSON.stringify(pendingState, null, 2) + '\n');
    fs.writeFileSync(treeEmptyPath, '1');
    const rKeep = cli(m, ['fetch', ...local(m), '--run', baseId, '--json']);
    assert.equal(rKeep.status, 0, rKeep.stderr);
    const kept = JSON.parse(fs.readFileSync(remoteRecPath, 'utf8'));
    assert.deepEqual(kept.usageReceipt?.cost, { gpuSeconds: 9.9, renderedFrames: 20 });

    // 4) 锁超时安全（!locked 严禁无锁写回）：预置存活的 record 锁文件，调用 agent op=record 超时未持锁时不得写回远端记录、不得删 .tree-empty
    const lockPath = path.join(m.remote, 'locks', `record-${baseId}.json`);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(remoteRecPath, JSON.stringify(pendingState, null, 2) + '\n');
    fs.writeFileSync(treeEmptyPath, '1');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), runId: baseId, startedAt: new Date().toISOString() }));
    try {
      const tok = encodeToken({ root: m.remote, runId: baseId, lockWaitMs: 80 });
      const agentRun = spawnSync(process.execPath, [path.join(ROOT, 'tools/remote/agent.mjs'), 'record', tok], { encoding: 'utf8', timeout: 10000 });
      assert.equal(agentRun.status, 0, agentRun.stderr);
      const onDisk = JSON.parse(fs.readFileSync(remoteRecPath, 'utf8'));
      assert.equal(onDisk.cleanup, 'tree-alive', '锁超时未持锁时严禁无锁覆盖写回远端记录');
      assert.equal(fs.existsSync(treeEmptyPath), true, '锁超时未持锁时严禁删掉 .tree-empty 标记');
    } finally {
      fs.rmSync(lockPath, { force: true });
    }
  } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
});

test('远端代理：已知渲染入口识别（含 package.json 全量渲染脚本）与强制独立回执判定，以及 Windows 取消先 IPC 优雅收尾超时再强杀', async () => {
  // 1) package.json 全部实际出帧/出片入口必须被识别，帮助/预检与非渲染命令不被误判
  const CLI = ['tools', 'cli.mjs'].join('/'); // 拆开写：CI 分流的引用图把路径字面量算作依赖，这里只是测试数据
  for (const cmd of [
    ['npm', 'run', 'stills'],
    ['npm', 'run', 'b:render', '--', 'films/demo'],
    ['npm.cmd', 'run', '--silent', 'b:render', '--', 'films/demo'],
    ['npm', 'run', 'video'],
    ['npm', 'run', 'video:4k'],
    ['npm', 'run', 'c:build'],
    ['npm', 'run', 'beiming:build'],
    ['npm', 'run', 'film', '--', 'build', 'films/demo'],
    ['npm', 'run', 'film', '--', 'stills', 'films/demo'],
    ['npm', 'run', 'offscreen', '--', 'batch', 'jobs.json'],
    ['node', 'engine/render/still.mjs', 'films/demo'],
    ['node', 'engine/render/native.mjs', 'films/demo'],
    ['node', 'engine/offscreen/cli.mjs', 'render', 'work.mjs'],
    ['node', 'tools/film/cli.mjs', 'render', 'films/demo'],
    ['beiming', 'film', 'build', 'films/demo'],
    ['/usr/local/bin/beiming', 'film', 'stills', 'films/demo'],
    ['node', CLI, 'film', 'render', 'films/demo'],
    ['node', CLI, 'b', 'render', 'films/demo'],
    ['beiming', 'offscreen', 'batch', 'jobs.json'],
  ]) {
    assert.equal(isRenderCommand(cmd), true, `应识别为渲染入口：${JSON.stringify(cmd)}`);
  }
  for (const cmd of [
    ['npm', 'run', 'stills', '--', '--help'],
    ['npm', 'run', 'b:preflight'],
    ['node', 'engine/render/native.mjs', '--check-only'],
    ['npm', 'run', 'film', '--', 'mix', 'films/demo'],
    ['npm', 'run', 'film', '--', 'qa', 'films/demo'],
    ['npm', 'run', 'offscreen', '--', 'probe', 'work.mjs'],
    ['beiming', 'film', 'qa', 'films/demo'],
    ['beiming', 'b', 'preflight', 'films/demo'],
    ['node', CLI, 'film', 'build', 'films/demo', '--help'],
    ['node', CLI, 'offscreen', 'probe', 'work.mjs'],
    ['node', '-e', 'console.log(1)'],
  ]) {
    assert.equal(isRenderCommand(cmd), false, `不应误判为渲染入口：${JSON.stringify(cmd)}`);
  }

  // 2) requireReceipt=true 时即使 stdout 信封带 data.cost，缺独立回执也绝不返回完整 cost，只把 stdout 证据留进 partialCost 进待补账
  const evNoRcpt = resolveUsageEvidence({
    envelope: { ok: true, exitCode: 0, data: { cost: { gpuSeconds: 3.2, renderedFrames: 48 } } },
    receipt: null,
    stdoutTruncated: false,
    requireReceipt: true,
  });
  assert.equal(evNoRcpt.cost, null, '缺独立回执时绝不得将 stdout data.cost 当成完整 cost');
  assert.equal(evNoRcpt.costGap, 'receipt-missing');
  assert.deepEqual(evNoRcpt.partialCost, { gpuSeconds: 3.2, renderedFrames: 48 });

  // 3) Windows 远端取消直连渲染器：先发 IPC { type: 'stop' } 让进程落盘 BEIMING_USAGE_RECEIPT 并以 143 退出，不触发 taskkill /T /F；
  //    负对照：无视 IPC 挂住的进程在宽限到期后触发强制结束回调
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-win-ipc-cancel-'));
  try {
    const receiptFile = path.join(tmpDir, 'win-cancel.usage.json');
    const readyFile = path.join(tmpDir, 'ready');
    const mockNative = `
      const fs = require('fs');
      const confirmed = { gpuSeconds: 2.34, renderedFrames: 48 };
      process.on('message', m => {
        if (m && m.type === 'stop') {
          fs.writeFileSync(process.env.BEIMING_USAGE_RECEIPT, JSON.stringify({ schemaVersion: 1, command: 'engine/render/native.mjs', metered: true, final: true, cost: confirmed }) + '\\n');
          process.stdout.write(JSON.stringify({ schemaVersion: 1, ok: false, exitCode: 143, command: 'native', error: { code: 'signal.sigterm', message: 'stopped', hint: null }, outputs: [], runJson: null, warnings: [], data: { cost: confirmed } }) + '\\n');
          process.exit(143);
        }
      });
      fs.writeFileSync(${JSON.stringify(readyFile)}, '1');
      setInterval(() => {}, 1000);
    `;
    let spawned = null;
    const killCalls = [];
    const runPromise = runGrouped(process.execPath, ['-e', mockNative], {
      cwd: tmpDir,
      env: { ...process.env, BEIMING_USAGE_RECEIPT: receiptFile },
      forceIpc: true,
      onSpawn: c => { spawned = c; },
    });
    await waitFor(() => fs.existsSync(readyFile) && spawned !== null);
    const stopRes = stopChildGracefully(spawned, {
      platform: 'win32',
      graceMs: 2500,
      kill: (c, sig) => { killCalls.push(sig); try { c.kill('SIGKILL'); } catch { /* 已退出或没有权限：忽略 */ } },
    });
    assert.equal(stopRes.method, 'ipc', 'Windows 节点子进程应先走 IPC 优雅通知');
    const res = await runPromise;
    assert.equal(res.code, 143);
    assert.deepEqual(killCalls, [], '优雅收尾在宽限内退出时不应触发强制强杀');
    const rcpt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    assert.equal(rcpt.final, true);
    assert.deepEqual(rcpt.cost, { gpuSeconds: 2.34, renderedFrames: 48 });

    // 负对照：忽略 IPC { type: 'stop' } 挂住的进程，宽限到期后必须触发强杀回调
    const readyHang = path.join(tmpDir, 'ready-hang');
    const hangScript = `
      const fs = require('fs');
      process.on('message', () => {});
      fs.writeFileSync(${JSON.stringify(readyHang)}, '1');
      setInterval(() => {}, 1000);
    `;
    let hangChild = null;
    const hangKills = [];
    const hangPromise = runGrouped(process.execPath, ['-e', hangScript], {
      cwd: tmpDir,
      env: process.env,
      forceIpc: true,
      onSpawn: c => { hangChild = c; },
    });
    await waitFor(() => fs.existsSync(readyHang) && hangChild !== null);
    const hangStop = stopChildGracefully(hangChild, {
      platform: 'win32',
      graceMs: 180,
      kill: (c, sig) => { hangKills.push(sig); try { c.kill('SIGKILL'); } catch { /* 已退出或没有权限：忽略 */ } },
    });
    assert.equal(hangStop.method, 'ipc');
    await hangPromise;
    assert.deepEqual(hangKills, ['SIGKILL'], '宽限超时未退出必须回退强杀');
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('并发取回同名异内容产物不得覆盖先落盘文件且 allFetched 必须现场复核磁盘哈希防误删远端原件；损坏/不可读远端记录保留真实错误码', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-remote-race-'));
  try {
    const srcA = path.join(tmpDir, 'remote-a', 'out', 'shared.txt');
    const srcB = path.join(tmpDir, 'remote-b', 'out', 'shared.txt');
    const dest = path.join(tmpDir, 'dest');
    fs.mkdirSync(path.dirname(srcA), { recursive: true });
    fs.mkdirSync(path.dirname(srcB), { recursive: true });
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(srcA, 'payload-from-run-A\n');
    fs.writeFileSync(srcB, 'payload-from-run-B\n');
    const shaA = createHash('sha256').update(fs.readFileSync(srcA)).digest('hex');
    const shaB = createHash('sha256').update(fs.readFileSync(srcB)).digest('hex');

    // 1) 精确复现并发窗口：两路都在下载前观察到目标文件不存在，随后 A 先落盘、B 后落盘
    let arrived = 0;
    let releaseBoth;
    const bothInFlight = new Promise(resolve => { releaseBoth = resolve; });
    let releaseB;
    const afterA = new Promise(resolve => { releaseB = resolve; });
    const makeBarrierTransport = isB => ({
      remotePath: (...segs) => path.join(...segs),
      get: async (remote, local) => {
        fs.copyFileSync(remote, local);
        arrived += 1;
        if (arrived === 2) releaseBoth();
        await bothInFlight;
        if (isB) await afterA;
      },
    });
    const fileA = { path: 'out/shared.txt', size: fs.statSync(srcA).size, sha256: shaA };
    const fileB = { path: 'out/shared.txt', size: fs.statSync(srcB).size, sha256: shaB };
    const pA = fetchOutputs(makeBarrierTransport(false), path.join(tmpDir, 'remote-a'), [fileA], dest).then(r => { releaseB(); return r; });
    const pB = fetchOutputs(makeBarrierTransport(true), path.join(tmpDir, 'remote-b'), [fileB], dest);
    const [resA, resB] = await Promise.all([pA, pB]);

    const destFile = path.join(dest, 'out', 'shared.txt');
    assert.equal(fs.readFileSync(destFile, 'utf8'), 'payload-from-run-A\n', '后完成者不得覆盖先落盘的已验收产物');
    assert.equal(resA.bad.length, 0, JSON.stringify(resA.bad));
    assert.equal(allFetched([fileA], resA.fetched, resA.bad, dest), true, '先落盘者磁盘哈希一致，允许清理远端');
    assert.equal(resB.bad.length, 1, '同名异内容后完成者必须报冲突');
    assert.match(resB.bad[0], /同名但内容不同/);
    assert.equal(allFetched([fileB], resB.fetched, resB.bad, dest), false, '冲突方严禁清理远端工作树');
    assert.deepEqual(fs.readdirSync(path.dirname(destFile)).filter(f => f.includes('.part')), [], '不应残留 .part 临时文件');

    // 2) 同名同内容并发取回：两者都成功复用，不报冲突
    const sameDest = path.join(tmpDir, 'dest-same');
    fs.mkdirSync(sameDest, { recursive: true });
    const srcA2 = path.join(tmpDir, 'remote-a2', 'out', 'same.txt');
    fs.mkdirSync(path.dirname(srcA2), { recursive: true });
    fs.writeFileSync(srcA2, 'identical-payload\n');
    const shaSame = createHash('sha256').update('identical-payload\n').digest('hex');
    const fileSame = { path: 'out/same.txt', size: Buffer.byteLength('identical-payload\n'), sha256: shaSame };
    let arrivedSame = 0;
    let releaseSame;
    const bothSame = new Promise(resolve => { releaseSame = resolve; });
    const sameTransport = {
      remotePath: (...segs) => path.join(...segs),
      get: async (remote, local) => {
        fs.copyFileSync(remote, local);
        arrivedSame += 1;
        if (arrivedSame === 2) releaseSame();
        await bothSame;
      },
    };
    const [s1, s2] = await Promise.all([
      fetchOutputs(sameTransport, path.join(tmpDir, 'remote-a2'), [fileSame], sameDest),
      fetchOutputs(sameTransport, path.join(tmpDir, 'remote-a2'), [fileSame], sameDest),
    ]);
    assert.equal(s1.bad.length, 0, JSON.stringify(s1.bad));
    assert.equal(s2.bad.length, 0, JSON.stringify(s2.bad));
    assert.equal(allFetched([fileSame], s1.fetched, s1.bad, sameDest), true);
    assert.equal(allFetched([fileSame], s2.fetched, s2.bad, sameDest), true);

    // 3) allFetched 清理前必须现场复核磁盘哈希：即使历史 fetched 列表记录过旧哈希，磁盘被改写后绝不允许清理远端
    fs.writeFileSync(destFile, 'tampered-after-fetch\n');
    assert.equal(allFetched([fileA], resA.fetched, resA.bad, dest), false, '磁盘内容已被篡改，allFetched 必须拒绝放行远端清理');

    // 4) op=record 区分 ENOENT（record-missing）与 JSON 损坏（record-corrupt）及失效锁并发原子接管
    const m = miniRepo();
    try {
      const baseRun = cli(m, ['run', ...local(m), '--no-setup', '--json', '--', 'node', '-e', 'process.exit(0)']);
      assert.equal(baseRun.status, 0, baseRun.stderr);
      const baseJson = JSON.parse(baseRun.stdout);
      const baseId = baseJson.remote.runId;
      const remoteRecPath = path.join(m.remote, 'runs', `${baseId}.json`);
      const localRecPath = path.join(m.repo, baseJson.runJson);
      const treeEmptyPath = path.join(m.remote, 'runs', `${baseId}.tree-empty`);
      const lockPath = path.join(m.remote, 'locks', `record-${baseId}.json`);
      const baseRec = JSON.parse(fs.readFileSync(remoteRecPath, 'utf8'));
      const pendingState = { ...baseRec, cleanup: 'tree-alive', tree: 'tracked', usage: 'incomplete', usageGaps: ['cleanup-tree-alive'] };

      // 4a) 预置死进程（不可能存活的超高 PID）的失效锁 + 4 路并发 fetch，验证原子接管与所有权释放零冲突
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      fs.writeFileSync(remoteRecPath, JSON.stringify(pendingState, null, 2) + '\n');
      fs.writeFileSync(localRecPath, JSON.stringify(pendingState, null, 2) + '\n');
      fs.writeFileSync(treeEmptyPath, '1');
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999999, host: os.hostname(), runId: baseId, startedAt: '2020-01-01T00:00:00.000Z' }));
      const staleConc = await Promise.all(Array.from({ length: 4 }, () => new Promise(resolve => {
        const c = spawn(process.execPath, [path.join(m.repo, 'tools/remote/cli.mjs'), 'fetch', ...local(m), '--run', baseId, '--json'], { cwd: m.repo, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '', err = '';
        c.stdout.on('data', d => { out += d; });
        c.stderr.on('data', d => { err += d; });
        c.on('close', code => resolve({ code, out, err }));
      })));
      for (const r of staleConc) assert.equal(r.code, 0, r.err || r.out);
      assert.equal(JSON.parse(fs.readFileSync(remoteRecPath, 'utf8')).cleanup, 'complete');
      assert.equal(fs.existsSync(lockPath), false, '失效锁接管完成后不应残留锁文件');
      assert.deepEqual(fs.readdirSync(path.dirname(lockPath)).filter(f => f.includes('.reap')), [], '不应残留接管锁文件');

      // 4b) 远端记录 JSON 损坏时必须报 record-corrupt 而非 record-missing
      fs.writeFileSync(remoteRecPath, '{corrupt-json');
      fs.rmSync(localRecPath, { force: true });
      const rCorrupt = cli(m, ['fetch', ...local(m), '--run', baseId, '--json']);
      assert.equal(rCorrupt.status, 1);
      assert.equal(JSON.parse(rCorrupt.stdout).error.code, 'record-corrupt');

      // 4c) 远端记录确实不存在时照常报 record-missing
      fs.rmSync(remoteRecPath, { force: true });
      const rMissing = cli(m, ['fetch', ...local(m), '--run', baseId, '--json']);
      assert.equal(rMissing.status, 1);
      assert.equal(JSON.parse(rMissing.stdout).error.code, 'record-missing');
    } finally { fs.rmSync(m.base, { recursive: true, force: true }); }
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

