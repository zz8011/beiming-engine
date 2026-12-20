// tools/dstack-render.mjs 的测试：在临时沙盒与桩命令（PATH）中验证未传 --crf 不生成 --crf null、
// 未传 --backends 时读取用户配置且缺省回退 ssh，以及 --json 信封只输出仓库相对路径。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { command } from '../../tools/dstack-render.mjs';
import { parseArgs } from '../../core/foundation/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IS_WIN = process.platform === 'win32';

function makeSandbox(t, userCfg = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-dstack-test-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const repo = path.join(base, 'repo');
  const binDir = path.join(base, 'bin');
  const captureDir = path.join(base, 'capture');
  const xdgDir = path.join(base, 'xdg');
  fs.mkdirSync(path.join(repo, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'films', 'demo'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(captureDir, { recursive: true });
  fs.mkdirSync(path.join(xdgDir, 'beiming'), { recursive: true });

  fs.copyFileSync(path.join(ROOT, 'tools/dstack-render.mjs'), path.join(repo, 'tools/dstack-render.mjs'));
  fs.cpSync(path.join(ROOT, 'tools/lib'), path.join(repo, 'tools/lib'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'core/foundation'), path.join(repo, 'core/foundation'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(repo, 'package.json'));
  fs.writeFileSync(path.join(repo, 'films/demo/index.html'), '<!doctype html><title>demo</title>\n');
  fs.writeFileSync(path.join(repo, 'films/demo/film.json'), JSON.stringify({ output: { frameCount: 48, fps: 24 } }));
  fs.writeFileSync(path.join(xdgDir, 'beiming/dstack.json'), JSON.stringify(userCfg, null, 2));

  if (!IS_WIN) {
    const writeStub = (name, body) => {
      const p = path.join(binDir, name);
      fs.writeFileSync(p, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
    };
    writeStub('ssh', `
      const fs = require('node:fs');
      const path = require('node:path');
      const cap = process.env.DSTACK_CAPTURE_DIR;
      if (cap) fs.appendFileSync(path.join(cap, 'calls.log'), 'ssh\\n');
      const args = process.argv.slice(2);
      const cmd = args.at(-1) || '';
      if (cmd.includes('dstack ps -a')) {
        process.stdout.write('bm-demo-abcde  done\\n');
      } else if (cmd.includes('raw_dstack.mp4.run.json')) {
        process.stdout.write(JSON.stringify({ timing: { renderSeconds: 2.0 }, output: { frames: 48 }, gpu: { renderer: 'MockGPU' } }) + '\\n');
      }
      process.exit(0);
    `);
    writeStub('scp', `
      const fs = require('node:fs');
      const path = require('node:path');
      const cap = process.env.DSTACK_CAPTURE_DIR;
      if (cap) fs.appendFileSync(path.join(cap, 'calls.log'), 'scp\\n');
      const args = process.argv.slice(2).filter(a => !a.startsWith('-'));
      const src = args[0];
      const dst = args[1] || '';
      if (src && fs.existsSync(src)) {
        const outName = dst.endsWith('.dstack.yml') ? 'task.dstack.yml' : path.basename(src);
        fs.copyFileSync(src, path.join(cap, outName));
      }
      process.exit(0);
    `);
    writeStub('rsync', `
      const fs = require('node:fs');
      const path = require('node:path');
      const cap = process.env.DSTACK_CAPTURE_DIR;
      if (cap) fs.appendFileSync(path.join(cap, 'calls.log'), 'rsync\\n');
      const args = process.argv.slice(2).filter(a => !a.startsWith('-'));
      const src = args[0] || '';
      const dst = args[1] || '';
      if (src.includes(':') && dst && !dst.includes(':')) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, 'fake-mp4-bytes');
      }
      process.exit(0);
    `);
  }

  return { repo, binDir, captureDir, xdgDir };
}

function runDstack(sb, args) {
  return spawnSync(process.execPath, [path.join(sb.repo, 'tools/dstack-render.mjs'), ...args], {
    cwd: sb.repo,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      PATH: `${sb.binDir}${path.delimiter}${process.env.PATH || ''}`,
      XDG_CONFIG_HOME: sb.xdgDir,
      DSTACK_CAPTURE_DIR: sb.captureDir,
    },
  });
}

test('选项声明：未传 --backends、--crf 与 --guard 时解析为 null，不遮蔽用户配置', () => {
  const { opts } = parseArgs(command, []);
  assert.equal(opts.backends, null, '未传 --backends 时应为 null，才能回落到用户配置');
  assert.equal(opts.crf, null, '未传 --crf 时应为 null');
  assert.equal(opts.guard, null, '未传 --guard 时应为 null，才能回落到用户配置');
});

test('未传 --crf 不生成 --crf null、--backends 读取用户配置且 --json 不泄漏本机绝对路径', { skip: IS_WIN ? 'Windows 不支持 PATH 中的 POSIX 桩脚本' : false }, t => {
  const sb = makeSandbox(t, { host: 'gpu-node', server: 'ctrl-node', backends: 'local,ssh' });
  const r = runDstack(sb, ['films/demo', '--json']);
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);

  const runJob = fs.readFileSync(path.join(sb.captureDir, 'run_job.sh'), 'utf8');
  assert.doesNotMatch(runJob, /--crf\s+null/, `未传 --crf 时不得生成 --crf null：\n${runJob}`);
  assert.doesNotMatch(runJob, /--crf\b/, `未传 --crf 时不应拼接 --crf 参数：\n${runJob}`);

  const taskYaml = fs.readFileSync(path.join(sb.captureDir, 'task.dstack.yml'), 'utf8');
  assert.match(taskYaml, /^backends:\s*\[local, ssh\]$/m, `未传 --backends 应采用用户配置：\n${taskYaml}`);

  const env = JSON.parse(r.stdout);
  assert.equal(env.ok, true);
  assert.equal(env.data.out, 'out/dstack_demo.mp4', `data.out 应为仓库相对路径，收到 ${env.data.out}`);
  assert.equal(env.outputs[0].path, 'out/dstack_demo.mp4', `outputs[0].path 应为仓库相对路径，收到 ${env.outputs[0].path}`);
  assert.equal(path.isAbsolute(env.data.out), false);
  assert.equal(path.isAbsolute(env.outputs[0].path), false);
});

test('显式传 --crf 0 与缺省 backends 回退 ssh 均正确生效', { skip: IS_WIN ? 'Windows 不支持 PATH 中的 POSIX 桩脚本' : false }, t => {
  const sb = makeSandbox(t, { host: 'gpu-node', server: 'ctrl-node' });
  const r = runDstack(sb, ['films/demo', '--crf', '0', '--out', 'out/custom/clip.mp4', '--json']);
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);

  const runJob = fs.readFileSync(path.join(sb.captureDir, 'run_job.sh'), 'utf8');
  assert.match(runJob, /--crf 0\b/, `显式传 --crf 0 应生成 --crf 0：\n${runJob}`);

  const taskYaml = fs.readFileSync(path.join(sb.captureDir, 'task.dstack.yml'), 'utf8');
  assert.match(taskYaml, /^backends:\s*\[ssh\]$/m, `用户配置未写 backends 时应默认 ssh：\n${taskYaml}`);

  const env = JSON.parse(r.stdout);
  assert.equal(env.data.out, 'out/custom/clip.mp4');
  assert.equal(env.outputs[0].path, 'out/custom/clip.mp4');
});

test('派发前门禁返回非零时立即以退出码 5 拦截，不触发任何 ssh/rsync/scp', { skip: IS_WIN ? 'Windows 不支持 PATH 中的 POSIX 桩脚本' : false }, t => {
  const sb = makeSandbox(t, { host: 'shared-gpu', server: 'ctrl-node' });
  const guardPath = path.join(sb.binDir, 'mock-guard-busy.mjs');
  fs.writeFileSync(guardPath, `#!${process.execPath}\nconsole.log('BUSY gpu_util=42% host=' + process.env.BEIMING_DSTACK_HOST);\nprocess.exit(1);\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(sb.xdgDir, 'beiming/dstack.json'), JSON.stringify({
    host: 'shared-gpu',
    server: 'ctrl-node',
    guards: { 'shared-gpu': guardPath },
  }));

  const r = runDstack(sb, ['films/demo', '--json']);
  assert.equal(r.status, 5, `门禁拒绝应退出码 5 (EXIT.BUSY)，收到 ${r.status}：\n${r.stderr}\n${r.stdout}`);
  const env = JSON.parse(r.stdout);
  assert.equal(env.ok, false);
  assert.equal(env.error.code, 'busy.remote-guard');
  assert.match(env.error.message, /BUSY gpu_util=42% host=shared-gpu/);
  assert.equal(fs.existsSync(path.join(sb.captureDir, 'calls.log')), false, '门禁拒绝后不得调用任何 ssh/rsync/scp');
});

test('派发前门禁通过时正常派发，且按 guards[host] 区分目标节点并允许 --guard 覆盖', { skip: IS_WIN ? 'Windows 不支持 PATH 中的 POSIX 桩脚本' : false }, t => {
  const sb = makeSandbox(t, { host: 'shared-gpu', server: 'ctrl-node' });
  const okGuard = path.join(sb.binDir, 'mock-guard-ok.mjs');
  const busyGuard = path.join(sb.binDir, 'mock-guard-busy.mjs');
  fs.writeFileSync(okGuard, `#!${process.execPath}\nimport fs from 'node:fs';\nimport path from 'node:path';\nfs.writeFileSync(path.join(process.env.DSTACK_CAPTURE_DIR, 'guard_env.json'), JSON.stringify({ host: process.env.BEIMING_DSTACK_HOST, gpu: process.env.BEIMING_DSTACK_GPU, film: process.env.BEIMING_DSTACK_FILM }));\nconsole.log('IDLE_OK');\nprocess.exit(0);\n`, { mode: 0o755 });
  fs.writeFileSync(busyGuard, `#!${process.execPath}\nconsole.log('BUSY');\nprocess.exit(1);\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(sb.xdgDir, 'beiming/dstack.json'), JSON.stringify({
    host: 'shared-gpu',
    server: 'ctrl-node',
    guards: { 'shared-gpu': okGuard },
  }));

  const rOk = runDstack(sb, ['films/demo', '--json']);
  assert.equal(rOk.status, 0, `${rOk.stderr}\n${rOk.stdout}`);
  const guardEnv = JSON.parse(fs.readFileSync(path.join(sb.captureDir, 'guard_env.json'), 'utf8'));
  assert.deepEqual(guardEnv, { host: 'shared-gpu', gpu: 'RTX5090:1', film: 'films/demo' });

  const rOther = runDstack(sb, ['films/demo', '--host', 'other-node', '--json']);
  assert.equal(rOther.status, 0, 'guards 仅绑定 shared-gpu 时，派发到 other-node 不应被误拦');

  const rOverride = runDstack(sb, ['films/demo', '--guard', busyGuard, '--json']);
  assert.equal(rOverride.status, 5, '--guard 应覆盖 dstack.json 里的门禁');

  const rMissing = runDstack(sb, ['films/demo', '--guard', path.join(sb.binDir, 'does-not-exist.sh'), '--json']);
  assert.equal(rMissing.status, 3, '不存在的门禁脚本应返回 EXIT.ENVIRONMENT (3)');
  assert.equal(JSON.parse(rMissing.stdout).error.code, 'env.guard-not-found');
});

// readStatus 留成参数是为了能确定性地模拟 procfs TOCTOU（open 成功后、read 之前进程被内核回收）。
function isTerminated(pid, readStatus = p => fs.readFileSync(`/proc/${p}/status`, 'utf8')) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return true;
    throw error;
  }
  if (process.platform !== 'linux') return false;

  // Linux 容器的 PID 1 可能尚未回收已退出的孤儿进程。
  try {
    // 进程在 open 与 read 之间被回收时 read 抛的是 ESRCH 而非 ENOENT：同样算已终止
    return /^State:\s*[ZX]/m.test(readStatus(pid));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return true;
    throw error;
  }
}

test('isTerminated：读 /proc/<pid>/status 抛 ESRCH（进程在 open 与 read 之间被回收）算已终止，其他错误码照抛', {
  skip: process.platform !== 'linux' && '只在 Linux 读 procfs',
}, () => {
  assert.equal(isTerminated(process.pid, () => { throw Object.assign(new Error('no such process, read'), { code: 'ESRCH' }); }), true);
  assert.equal(isTerminated(process.pid, () => 'State:\tS (sleeping)\n'), false, '仍在运行');
  assert.throws(() => isTerminated(process.pid, () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }), e => e.code === 'EACCES');
});

function writeDelayedGuardDescendant(sb) {
  fs.writeFileSync(path.join(sb.repo, 'descendant.cjs'), `
    const fs = require('node:fs');
    fs.writeFileSync('descendant.pid.tmp', String(process.pid));
    fs.renameSync('descendant.pid.tmp', 'descendant.pid');
    setTimeout(() => fs.writeFileSync('late-marker', ''), 4500);
  `);
}

function assertGuardTimeout(sb, r) {
  assert.ifError(r.error);
  assert.equal(r.status, 124, `${r.stderr}\n${r.stdout}`);
  assert.equal(JSON.parse(r.stdout).error.code, 'timeout.remote-guard');
  assert.equal(fs.existsSync(path.join(sb.repo, 'late-marker')), false, '门禁返回前后代已写入标记文件');
}

function readDescendantPid(sb, r) {
  const pidPath = path.join(sb.repo, 'descendant.pid');
  assert.ok(fs.existsSync(pidPath), `后代进程未写出 PID 文件\n${r.stderr}\n${r.stdout}`);
  const pid = Number(fs.readFileSync(pidPath, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0);
  return pid;
}

async function assertGuardDescendantTerminated(sb, descendantPid) {
  try {
    assert.ok(isTerminated(descendantPid), `超时后代进程 ${descendantPid} 仍在运行`);
  } finally {
    await delay(2500);
    assert.equal(fs.existsSync(path.join(sb.repo, 'late-marker')), false, '超时后代进程仍写入了标记文件');
  }
}

test('字符串门禁超时会终止后代进程', async t => {
  const sb = makeSandbox(t, { host: 'mock-gpu', server: 'mock-control', guardTimeoutMs: 2500 });
  writeDelayedGuardDescendant(sb);
  const r = runDstack(sb, [
    'films/demo', '--guard', `"${process.execPath}" descendant.cjs && echo guard-complete`, '--json',
  ]);
  assertGuardTimeout(sb, r);
  await assertGuardDescendantTerminated(sb, readDescendantPid(sb, r));
});

test('数组门禁父进程先退出时仍会按期限返回超时', {
  skip: IS_WIN ? 'Windows 下 Node 子进程退出后 stdout/stderr 管道不会由孙进程继续保活，该场景为 POSIX 进程组/管道继承语义' : false,
}, async t => {
  const sb = makeSandbox(t, {
    host: 'mock-gpu', server: 'mock-control', guardTimeoutMs: 2500,
    guards: { 'mock-gpu': [process.execPath, 'parent.cjs'] },
  });
  writeDelayedGuardDescendant(sb);
  fs.writeFileSync(path.join(sb.repo, 'parent.cjs'), `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    spawn(process.execPath, ['descendant.cjs'], { stdio: 'inherit' });
    setInterval(() => {
      if (fs.existsSync('descendant.pid')) process.exit(0);
    }, 20);
  `);

  const r = runDstack(sb, ['films/demo', '--json']);
  assertGuardTimeout(sb, r);
  await assertGuardDescendantTerminated(sb, readDescendantPid(sb, r));
});
