// C 路线 · 历史复刻运行时（tools/c-runtime.mjs）的测试：命令行约定、隔离运行时不碰 vendor 与家目录、build.sh 改写、SY 适配页。
// 运行：node --test "tests/c-style/*.test.mjs"
// 真建一次运行时（约 1 秒、复制约 110 MB 到临时目录）需要一个装了 numpy、scipy、soundfile 的 Python：
//   用环境变量 PYTHON 或 BEIMING_PY 指定；没有就跳过那一项（其余照跑）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rewriteBuild, syAdapter, samplerNeeds, parse, Fail, nodeModulesPlan, inspectIsolatedInstall, publishRuntime, relocateVenvLaunchers } from '../../tools/c-runtime.mjs';
import { npmInvocation } from '../../tools/env/lib/proc.mjs';
import { copyLockedFiles, manifestOfFiles } from '../../tools/lib/vendor.mjs';
// 有超时后结束的墙钟上界（< 15 秒）：不和别的测试同时跑，在所有并发测试之后单独跑（tools/run-tests.mjs 的串行阶段）
export const BEIMING_TEST_SERIAL = '超时后结束的墙钟上界（< 15 秒）';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOOL = path.join(ROOT, 'tools/c-runtime.mjs');
const run = (args, env = {}) => spawnSync(process.execPath, [TOOL, ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env } });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'c-runtime-test-'));
const envOf = r => JSON.parse(r.stdout);   // --json：stdout 只有一个信封对象（可能跨多行）

test('--help：退出码 0、打印用法、不建运行时目录', () => {
  const d = tmp(), out = path.join(d, 'rt');
  const r = run(['setup', '--out', out, '--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /用法/);
  assert.equal(fs.existsSync(out), false);
  fs.rmSync(d, { recursive: true, force: true });
});

test('用法错误退出码 2，--json 信封 error.code 以 usage. 开头并带下一步', () => {
  for (const [args, code] of [
    [['bogus'], 'usage.unknown-subcommand'],
    [['setup', '--nope'], 'usage.unknown-option'],
    [['setup', '--out'], 'usage.missing-value'],
    [['build'], 'usage.c-runtime'],
    [['build', '/no/such/dir'], 'usage.c-runtime'],
    [['sy', '99'], 'usage.c-runtime'],
    [['build', 'a', 'b'], 'usage.extra-argument'],
    [['setup', 'x'], 'usage.extra-argument'],
    [['setup', '--timeout', '3'], 'usage.option-not-for-subcommand'],
    [['status', '--video'], 'usage.option-not-for-subcommand'],
    [['build', 'x', '--timeout', '-1'], 'usage.bad-value'],
    [[], 'usage.missing-argument'],
  ]) {
    const r = run([...args, '--json']);
    assert.equal(r.status, 2, args.join(' '));
    const e = envOf(r);
    assert.equal(e.schemaVersion, 1);
    assert.equal(e.ok, false); assert.equal(e.exitCode, 2);
    assert.equal(e.error.code, code, args.join(' '));
  }
});

test('运行时目录不许放在 cases/ 下、家目录或 ~/lemo-opuscar', () => {
  assert.equal(run(['setup', '--dry-run', '--out', path.join(ROOT, 'cases', 'x')]).status, 2);
  assert.equal(run(['setup', '--dry-run', '--out', os.homedir()]).status, 2);
  assert.equal(run(['setup', '--dry-run', '--out', path.join(os.homedir(), 'lemo-opuscar')]).status, 2);
});

test('status：运行时不存在时退出码 3，--json 信封可解析', () => {
  const d = tmp();
  const r = run(['status', '--out', path.join(d, 'none'), '--json']);
  assert.equal(r.status, 3);
  const e = envOf(r);
  assert.match(e.error.code, /^env\./);
  assert.match(e.error.hint, /setup/);
  fs.rmSync(d, { recursive: true, force: true });
});

test('nodeModulesPlan：仓库根 three 版本与 Lemo 快照锁不一致时规划 isolated 模式而非误报阻断', () => {
  const d = tmp(), lemoDir = path.join(d, 'lemo'), rootNm = path.join(d, 'root-nm');
  fs.mkdirSync(lemoDir, { recursive: true });
  fs.mkdirSync(path.join(rootNm, 'three'), { recursive: true });
  fs.mkdirSync(path.join(rootNm, 'playwright-core'), { recursive: true });
  const lock = { lockfileVersion: 3, packages: { 'node_modules/three': { version: '0.170.0' }, 'node_modules/playwright-core': { version: '1.63.0' } } };
  fs.writeFileSync(path.join(lemoDir, 'package-lock.json'), JSON.stringify(lock));
  fs.writeFileSync(path.join(rootNm, 'three', 'package.json'), JSON.stringify({ name: 'three', version: '0.187.0' }));
  fs.writeFileSync(path.join(rootNm, 'playwright-core', 'package.json'), JSON.stringify({ name: 'playwright-core', version: '1.63.0' }));
  const nm = nodeModulesPlan({ commit: 'c'.repeat(40) }, lemoDir, { rootNm });
  assert.equal(nm.mode, 'isolated');
  assert.equal(nm.lockSha256.length, 64);
  assert.deepEqual(nm.want, { 'playwright-core': '1.63.0', three: '0.170.0' });
  assert.equal(nm.problems.length, 1);
  assert.match(nm.problems[0], /three/);
  fs.rmSync(d, { recursive: true, force: true });
});

test('nodeModulesPlan：仓库根与 Lemo 快照锁全部一致时维持 root 模式（零回归）', () => {
  const d = tmp(), lemoDir = path.join(d, 'lemo'), rootNm = path.join(d, 'root-nm');
  fs.mkdirSync(lemoDir, { recursive: true });
  fs.mkdirSync(path.join(rootNm, 'three'), { recursive: true });
  fs.mkdirSync(path.join(rootNm, 'playwright-core'), { recursive: true });
  const lock = { lockfileVersion: 3, packages: { 'node_modules/three': { version: '0.170.0' }, 'node_modules/playwright-core': { version: '1.63.0' } } };
  fs.writeFileSync(path.join(lemoDir, 'package-lock.json'), JSON.stringify(lock));
  fs.writeFileSync(path.join(rootNm, 'three', 'package.json'), JSON.stringify({ name: 'three', version: '0.170.0' }));
  fs.writeFileSync(path.join(rootNm, 'playwright-core', 'package.json'), JSON.stringify({ name: 'playwright-core', version: '1.63.0' }));
  const nm = nodeModulesPlan({ commit: 'c'.repeat(40) }, lemoDir, { rootNm });
  assert.equal(nm.mode, 'root');
  assert.deepEqual(nm.problems, []);
  assert.deepEqual(nm.have, nm.want);
  fs.rmSync(d, { recursive: true, force: true });
});

test('publishRuntime 继承旧运行时目录权限，替换 0700 stage 不收紧目录权限', () => {
  const work = tmp();
  try {
    const dir = path.join(work, 'rt');
    const stage = path.join(work, 'rt.stage-abc');
    fs.mkdirSync(dir, { mode: 0o775 });
    fs.mkdirSync(stage, { mode: 0o700 });
    if (process.platform !== 'win32') {
      fs.chmodSync(dir, 0o775); // mkdir 的 mode 受 umask 影响（0022 下实得 0755），显式 chmod 让夹具初权限确定为 0775
      fs.chmodSync(stage, 0o700);
    }
    fs.writeFileSync(path.join(stage, 'runtime.json'), '{}');
    publishRuntime(stage, dir, true);
    assert.ok(fs.existsSync(path.join(dir, 'runtime.json')));
    // POSIX 才有 mode 位可断言（Windows NTFS 的 statSync().mode 恒为 0666）；替换/保留断言两平台都跑
    if (process.platform !== 'win32') assert.equal(fs.statSync(dir).mode & 0o777, 0o775, '替换后应继承旧目录 0775');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// POSIX 属组/特殊位场景用注入的 chownSync 替身模拟共享组目录（无 root 也能全绿、0 skip；Windows 无 mode 位可断言，跳过）
const chownThrows = () => { throw new Error('EPERM: 无权限改属组'); };
const POSIX_MODE_TEST = process.platform === 'win32' ? 'Windows 无 POSIX mode 位；另由 POSIX CI 覆盖' : false;

test('publishRuntime 属组无法保真时保持 0700，不把旧组权限暴露给新主组', { skip: POSIX_MODE_TEST }, () => {
  const work = tmp();
  try {
    const dir = path.join(work, 'rt');
    const stage = path.join(work, 'rt.stage-abc');
    fs.mkdirSync(dir, { mode: 0o770 });
    fs.mkdirSync(stage, { mode: 0o700 });
    fs.chmodSync(dir, 0o770);
    fs.chmodSync(stage, 0o700);
    fs.writeFileSync(path.join(stage, 'runtime.json'), '{}');
    // 夹具与 stage 同组（本机无 root 无法造出真跨组目录），用替身模拟「属组不同且 chown 失败」→ 必须显式保持 0700
    const realLstat = fs.lstatSync;
    fs.lstatSync = (p, opts) => {
      const st = realLstat(p, opts);
      if (p === stage) return { ...st, gid: st.gid + 1000 };   // 假装 stage 属组与旧目录不同
      return st;
    };
    try {
      publishRuntime(stage, dir, true, { chownSync: chownThrows });
    } finally {
      fs.lstatSync = realLstat;
    }
    assert.ok(fs.existsSync(path.join(dir, 'runtime.json')));
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, '属组保不住时 stage 必须保持 0700，不得继承旧目录 0770');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('publishRuntime 属组一致时继承 sticky/setgid 与 rwx 并剔除 setuid', { skip: POSIX_MODE_TEST }, () => {
  for (const [initial, want] of [[0o7770, 0o3770], [0o2775, 0o2775]]) {   // setgid 目录 / sticky+setgid 目录
    const work = tmp();
    try {
      const dir = path.join(work, 'rt');
      const stage = path.join(work, 'rt.stage-abc');
      fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(stage);
      // setuid 在目录上可设置但通常被忽略；继承时一并剔除，验证 mask 为 0o3777
      fs.chmodSync(dir, initial | 0o4000);
      fs.chmodSync(stage, 0o700);
      fs.writeFileSync(path.join(stage, 'runtime.json'), '{}');
      publishRuntime(stage, dir, true);
      assert.ok(fs.existsSync(path.join(dir, 'runtime.json')));
      assert.equal(fs.statSync(dir).mode & 0o7777, want, `继承后 mode 位应为 ${want.toString(8)}`);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
});

test('publishRuntime 旧目录带 sticky 但 chmod 未保住时回退 0700 不放开写位', { skip: POSIX_MODE_TEST }, () => {
  const work = tmp();
  try {
    const dir = path.join(work, 'rt');
    const stage = path.join(work, 'rt.stage-abc');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(stage);
    fs.chmodSync(dir, 0o1777);
    fs.chmodSync(stage, 0o700);
    fs.writeFileSync(path.join(stage, 'runtime.json'), '{}');
    const realChmod = fs.chmodSync;
    const calls = [];
    // 替身：继承 chmod 之后把 sticky 从 stage 上抹掉，复现「chmod 后没保住 sticky」的场景（随后核验 lstat 应读不到 sticky → 触发回退）
    fs.chmodSync = (p, m) => {
      calls.push(m);
      realChmod(p, m);
      if (p === stage) realChmod(stage, m & ~0o1000);
    };
    try {
      publishRuntime(stage, dir, true);
    } finally {
      fs.chmodSync = realChmod;
    }
    assert.ok(fs.existsSync(path.join(dir, 'runtime.json')));
    assert.equal(fs.statSync(dir).mode & 0o7777, 0o700, 'sticky 没保住必须回退 0700');
    assert.ok(calls.includes(0o700), '应有一次显式回退 0700 的 chmod');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('publishRuntime 属组不同且 chmod(0700) 回退失败时中止，旧目录与内容原样不动', { skip: POSIX_MODE_TEST }, () => {
  const work = tmp();
  try {
    const dir = path.join(work, 'rt');
    const stage = path.join(work, 'rt.stage-abc');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(stage, { recursive: true });
    fs.chmodSync(dir, 0o770);
    fs.writeFileSync(path.join(dir, 'runtime.json'), '{"keep":"me"}');
    fs.writeFileSync(path.join(stage, 'runtime.json'), '{"new":true}');
    const realChmod = fs.chmodSync;
    // 替身：任何 chmod(stage, 0700) 都失败（EPERM/EACCES），复现「回退无法完成」→ 必须在目录替换前中止，绝不带着 stage 顶替旧目录发布
    fs.chmodSync = (p, m) => { if (p === stage) throw new Error('EACCES: 无法收紧 stage 权限'); realChmod(p, m); };
    const realLstat = fs.lstatSync;
    fs.lstatSync = (p, opts) => {
      const st = realLstat(p, opts);
      if (p === stage) return { ...st, gid: st.gid + 1000 };   // 假装 stage 属组与旧目录不同，逼出回退分支
      return st;
    };
    try {
      assert.throws(() => publishRuntime(stage, dir, true, { chownSync: chownThrows }), e => e instanceof Fail && e.exitCode === 3);
    } finally {
      fs.chmodSync = realChmod;
      fs.lstatSync = realLstat;
    }
    assert.equal(fs.existsSync(dir), true, '中止后旧目录必须还在');
    assert.equal(fs.existsSync(stage), true, '中止后 stage 必须还在，供上层 finally 清理，不得被改名顶替');
    assert.equal(fs.existsSync(`${stage}.previous`), false, '中止必须发生在第一次目录替换之前，不得留下旧目录备份');
    assert.equal(fs.readFileSync(path.join(dir, 'runtime.json'), 'utf8'), '{"keep":"me"}', '旧目录内容必须原样不动');
    assert.equal(fs.statSync(dir).mode & 0o7777, 0o770, '旧目录权限位不得被动过');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('publishRuntime 旧目录带 sticky 但 chmod(0700) 回退也失败时中止，旧目录与内容原样不动', { skip: POSIX_MODE_TEST }, () => {
  const work = tmp();
  try {
    const dir = path.join(work, 'rt');
    const stage = path.join(work, 'rt.stage-abc');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(stage, { recursive: true });
    fs.chmodSync(dir, 0o1777);
    fs.writeFileSync(path.join(dir, 'runtime.json'), '{"keep":"me"}');
    fs.writeFileSync(path.join(stage, 'runtime.json'), '{"new":true}');
    const realChmod = fs.chmodSync;
    // 替身：继承 chmod 后把 sticky 从 stage 上抹掉（触发回退核验），且回退用的 chmod(stage, 0700) 抛错 → 中止发布
    fs.chmodSync = (p, m) => {
      realChmod(p, m);
      if (p === stage) {
        if ((m & 0o1000) !== 0) realChmod(stage, m & ~0o1000);
        if (m === 0o700) throw new Error('EPERM: 无法收紧 stage 权限');
      }
    };
    try {
      assert.throws(() => publishRuntime(stage, dir, true), e => e instanceof Fail && e.exitCode === 3);
    } finally {
      fs.chmodSync = realChmod;
    }
    assert.equal(fs.existsSync(dir), true, '中止后旧目录必须还在');
    assert.equal(fs.existsSync(stage), true, '中止后 stage 必须还在，供上层 finally 清理，不得被改名顶替');
    assert.equal(fs.existsSync(`${stage}.previous`), false, '中止必须发生在第一次目录替换之前，不得留下旧目录备份');
    assert.equal(fs.readFileSync(path.join(dir, 'runtime.json'), 'utf8'), '{"keep":"me"}', '旧目录内容必须原样不动');
    assert.equal(fs.statSync(dir).mode & 0o7777, 0o1777, '旧目录权限位不得被动过');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('publishRuntime chmod 无报错但权限位未实际生效时中止，旧目录与内容原样不动', { skip: POSIX_MODE_TEST }, () => {
  const work = tmp();
  try {
    const dir = path.join(work, 'rt');
    const stage = path.join(work, 'rt.stage-abc');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(stage, { recursive: true });
    fs.chmodSync(dir, 0o770);
    fs.writeFileSync(path.join(dir, 'runtime.json'), '{"keep":"me"}');
    fs.writeFileSync(path.join(stage, 'runtime.json'), '{"new":true}');
    const realChmod = fs.chmodSync;
    // 替身：chmod 调用返回成功但对 stage 实际不改位（某些文件系统/挂载会这样）→ 读回确认必须发现「未生效」，在目录替换前中止
    fs.chmodSync = (p, m) => { if (p === stage) return; realChmod(p, m); };
    const realLstat = fs.lstatSync;
    fs.lstatSync = (p, opts) => {
      const st = realLstat(p, opts);
      if (p === stage) return { ...st, gid: st.gid + 1000 };   // 假装 stage 属组与旧目录不同，逼出回退 0700 分支
      return st;
    };
    try {
      assert.throws(() => publishRuntime(stage, dir, true, { chownSync: chownThrows }), e => e instanceof Fail && e.exitCode === 3);
    } finally {
      fs.chmodSync = realChmod;
      fs.lstatSync = realLstat;
    }
    assert.equal(fs.existsSync(dir), true, '中止后旧目录必须还在');
    assert.equal(fs.existsSync(stage), true, '中止后 stage 必须还在，供上层 finally 清理，不得被改名顶替');
    assert.equal(fs.existsSync(`${stage}.previous`), false, '中止必须发生在第一次目录替换之前，不得留下旧目录备份');
    assert.equal(fs.readFileSync(path.join(dir, 'runtime.json'), 'utf8'), '{"keep":"me"}', '旧目录内容必须原样不动');
    assert.equal(fs.statSync(dir).mode & 0o7777, 0o770, '旧目录权限位不得被动过');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('publishRuntime sticky 回退 chmod 后 sticky 实际被剔但 0700 未生效时中止，旧目录与内容原样不动', { skip: POSIX_MODE_TEST }, () => {
  const work = tmp();
  try {
    const dir = path.join(work, 'rt');
    const stage = path.join(work, 'rt.stage-abc');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(stage, { recursive: true });
    fs.chmodSync(dir, 0o1777);
    fs.writeFileSync(path.join(dir, 'runtime.json'), '{"keep":"me"}');
    fs.writeFileSync(path.join(stage, 'runtime.json'), '{"new":true}');
    const realChmod = fs.chmodSync;
    // 替身：继承 chmod 后把 sticky 从 stage 上抹掉（触发回退核验），但回退用的 chmod(stage, 0700) 返回成功却未生效（实际位回到剔 sticky 后的组/他写开放态）→ 读回确认必须发现 0700 未生效并中止
    fs.chmodSync = (p, m) => {
      realChmod(p, m);
      if (p === stage) {
        if ((m & 0o1000) !== 0) realChmod(stage, m & ~0o1000);
        if (m === 0o700) realChmod(stage, 0o077);   // 0700 调用「成功」但实际位仍是开放的组/他写
      }
    };
    try {
      assert.throws(() => publishRuntime(stage, dir, true), e => e instanceof Fail && e.exitCode === 3);
    } finally {
      realChmod(stage, 0o700);   // 中止后 stage 可能带着替身造成的开放写位，先恢复可清理权限再摘替身
      fs.chmodSync = realChmod;
    }
    assert.equal(fs.existsSync(dir), true, '中止后旧目录必须还在');
    assert.equal(fs.existsSync(stage), true, '中止后 stage 必须还在，供上层 finally 清理，不得被改名顶替');
    assert.equal(fs.existsSync(`${stage}.previous`), false, '中止必须发生在第一次目录替换之前，不得留下旧目录备份');
    assert.equal(fs.readFileSync(path.join(dir, 'runtime.json'), 'utf8'), '{"keep":"me"}', '旧目录内容必须原样不动');
    assert.equal(fs.statSync(dir).mode & 0o7777, 0o1777, '旧目录权限位不得被动过');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('publishRuntime 清理旧备份失败不掩盖已发布成功态', () => {
  const work = tmp();
  try {
    const dir = path.join(work, 'rt');
    const stage = path.join(work, 'rt.stage-abc');
    fs.mkdirSync(dir, { mode: 0o775 });
    fs.mkdirSync(stage);
    fs.writeFileSync(path.join(stage, 'runtime.json'), '{}');
    const realRmSync = fs.rmSync;
    fs.rmSync = () => { throw new Error('cleanup boom'); };
    try {
      publishRuntime(stage, dir, true);
    } finally {
      fs.rmSync = realRmSync;
    }
    assert.ok(fs.existsSync(path.join(dir, 'runtime.json')), '清理旧备份失败不得让发布看起来失败');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('relocateVenvLaunchers 只替换文本 launcher，跳过 .exe 二进制字节替换', () => {
  const work = tmp();
  try {
    const dir = path.join(work, 'rt');
    const stage = path.join(work, 'rt.stage-abc');
    const venv = path.join(stage, '.venv');
    const bin = path.join(venv, process.platform === 'win32' ? 'Scripts' : 'bin');   // 生产代码按平台扫 Scripts/bin
    fs.mkdirSync(bin, { recursive: true });
    const suffix = stage.slice(dir.length);
    fs.writeFileSync(path.join(venv, 'pyvenv.cfg'), `home = ${stage}\n`);
    const text = `#!/bin/sh\nPY="${stage}${path.sep}${path.basename(bin)}${path.sep}python"\n`;
    fs.writeFileSync(path.join(bin, 'activate'), text);
    const exe = Buffer.concat([Buffer.from(`MZ${suffix}`), Buffer.from([0x00, 0x01, 0x02])]);
    fs.writeFileSync(path.join(bin, 'python.exe'), exe);
    relocateVenvLaunchers(stage, dir);
    assert.ok(!fs.readFileSync(path.join(bin, 'activate'), 'utf8').includes(suffix), '文本 launcher 应去掉 stage 后缀');
    assert.deepEqual(fs.readFileSync(path.join(bin, 'python.exe')), exe, '.exe 二进制不得被字节替换');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('inspectIsolatedInstall 读取 package-lock.json 前拒绝符号链接', () => {
  const work = tmp();
  try {
    const dir = path.join(work, 'rt');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules'));
    const lockText = JSON.stringify({ lockfileVersion: 3, packages: {} });
    const real = path.join(work, 'real-lock.json');
    fs.writeFileSync(real, lockText);
    fs.writeFileSync(path.join(dir, 'package-lock.json'), lockText);
    const lockSha256 = crypto.createHash('sha256').update(lockText).digest('hex');
    inspectIsolatedInstall(dir, lockSha256);
    fs.unlinkSync(path.join(dir, 'package-lock.json'));
    fs.symlinkSync(real, path.join(dir, 'package-lock.json'), 'file');
    assert.throws(() => inspectIsolatedInstall(dir, lockSha256), (error) => error instanceof Fail && error.exitCode === 4 && /实体文件/.test(error.message));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('npmInvocation 把相对 npm_execpath 解析成绝对路径再检查与返回', () => {
  const work = tmp();
  try {
    const cli = path.join(work, 'npm-cli.js');
    fs.writeFileSync(cli, '');
    const rel = path.relative(process.cwd(), cli);
    // Windows runner 的 os.tmpdir() 与 cwd 常跨盘符，path.relative 只能返回绝对路径；相对路径断言只在能构造时有效（生产 resolve 逻辑两平台都验证）
    if (path.isAbsolute(rel)) assert.equal(process.platform, 'win32', `夹具应能构造相对路径，实际得到：${rel}`);
    const invocation = npmInvocation({ npm_execpath: rel });
    assert.ok(invocation, '相对 npm_execpath 应被识别');
    assert.equal(path.isAbsolute(invocation.args[0]), true);
    assert.equal(fs.realpathSync(invocation.args[0]), fs.realpathSync(cli));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

const PY = process.env.PYTHON || process.env.BEIMING_PY;
const pyOk = PY && spawnSync(PY, ['-c', 'import numpy, scipy, soundfile'], { stdio: 'ignore' }).status === 0;

test('setup --dry-run --json 保留 schema v1 的 data.node 顶层锁定版本', () => {
  const result = run(['setup', '--venv', '--dry-run', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const { schemaVersion, data } = envOf(result);
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'cases/vendor/lemo-opuscar/package-lock.json')));
  assert.equal(schemaVersion, 1);
  assert.deepEqual(data.node, { three: lock.packages['node_modules/three'].version,
    'playwright-core': lock.packages['node_modules/playwright-core'].version });
  assert.equal(data.nodeRuntime.mode, 'isolated');
  assert.deepEqual(data.nodeRuntime.versions, data.node);
  assert.ok(data.nodeRuntime.problems.some(problem => problem.includes('three')));
});

test('setup 真建一次：只复制锁里的文件、按历史快照隔离安装 node_modules、写转发小脚本；不碰 vendor 与家目录', { skip: pyOk ? false : '没有设 PYTHON / BEIMING_PY（要带 numpy、scipy、soundfile）' }, () => {
  const d = tmp(), out = path.join(d, 'rt'), home = path.join(d, 'home');
  fs.mkdirSync(home);
  const vendorBefore = spawnSync('git', ['status', '--porcelain', '--', 'cases/vendor'], { cwd: ROOT, encoding: 'utf8', maxBuffer: Infinity }).stdout;
  const r = run(['setup', '--out', out, '--python', PY, '--json'], { HOME: home, USERPROFILE: home });
  assert.equal(r.status, 0, r.stderr);
  const e = envOf(r);
  assert.equal(e.ok, true);
  const rt = JSON.parse(fs.readFileSync(path.join(out, 'runtime.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'cases/vendor/lock.json'), 'utf8')).repositories.find(x => x.name === 'lemo-opuscar');
  assert.equal(rt.commit, lock.commit);
  assert.equal(rt.files, lock.files.length);
  for (const f of lock.files.slice(0, 50)) assert.equal(fs.statSync(path.join(out, f.path)).size, f.size, f.path);
  assert.equal(rt.node.mode, 'isolated');
  assert.ok(fs.lstatSync(path.join(out, 'node_modules')).isDirectory());
  assert.deepEqual(inspectIsolatedInstall(out, rt.node.lockSha256), rt.node.integrity);
  for (const name of ['three', 'playwright-core']) {
    const installed = JSON.parse(fs.readFileSync(path.join(out, 'node_modules', name, 'package.json')));
    assert.equal(installed.version, e.data.node[name]);
  }
  assert.match(fs.readFileSync(path.join(out, '.venv', 'bin', 'python'), 'utf8'), /^#!\/bin\/sh\n# c-runtime/);
  assert.deepEqual(fs.readdirSync(home), [], '家目录里不该多出任何东西');
  assert.equal(spawnSync('git', ['status', '--porcelain', '--', 'cases/vendor'], { cwd: ROOT, encoding: 'utf8', maxBuffer: Infinity }).stdout, vendorBefore);
  // 再跑一次：清单一致就跳过复制，仍然成功（幂等）
  const again = run(['setup', '--out', out, '--python', PY]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stderr, /跳过复制/);
  assert.equal(run(['status', '--out', out]).status, 0);
  fs.rmSync(d, { recursive: true, force: true });
});

test('rewriteBuild：LIB= 指到运行时、$LIB/.venv/bin/python 换成 $C_RUNTIME_PY，给单条命令设 LIB 的写法不动', () => {
  const src = [
    '#!/bin/sh', 'set -e', 'LIB=/old/lemo   # 注释', 'HERE=$(cd "$(dirname "$0")" && pwd)', 'PY="$LIB/.venv/bin/python"',
    '"$LIB/.venv/bin/python" "$HERE/mix.py"', 'LIB=${LIB_OVERRIDE:-$LIB}; export LIB', 'LIB="$LIB" .venv/bin/python "$P/mix.py"', '',
  ].join('\n');
  const { text, notes } = rewriteBuild(src, '/rt/lemo');
  assert.match(text, /^LIB='\/rt\/lemo' {3}# c-runtime：原为 \/old\/lemo$/m);
  assert.match(text, /^PY="\$C_RUNTIME_PY"$/m);
  assert.match(text, /^"\$C_RUNTIME_PY" "\$HERE\/mix\.py"$/m);
  assert.match(text, /^LIB=\$\{LIB_OVERRIDE:-\$LIB\}; export LIB$/m);
  assert.match(text, /^LIB="\$LIB" \.venv\/bin\/python/m);
  assert.equal(notes.length, 2);
});

test('rewriteBuild：没有 LIB= 或还有没替换的还原标记时以退出码 4 停下', () => {
  assert.throws(() => rewriteBuild('echo hi\n', '/rt'), e => e instanceof Fail && e.exitCode === 4);
  assert.throws(() => rewriteBuild('LIB=/x\nscp a @@ROG_HOST@@:b\n', '/rt'), e => e instanceof Fail && e.exitCode === 4 && /ROG_HOST/.test(e.message));
});

test('build：源码模式还原、缺还原记录、没有运行时都在运行前停下', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'build.sh'), 'LIB=/x\n');
  assert.equal(run(['build', d]).status, 4);                       // 缺 ARCHIVE-RESTORED.json
  fs.writeFileSync(path.join(d, 'ARCHIVE-RESTORED.json'), JSON.stringify({ case: 'style-02-watercolor', sourceOnly: true }));
  const r = run(['build', d, '--json']);
  assert.equal(r.status, 4);
  assert.match(envOf(r).error.hint, /--download/);
  fs.writeFileSync(path.join(d, 'ARCHIVE-RESTORED.json'), JSON.stringify({ case: 'style-02-watercolor', sourceOnly: false }));
  assert.equal(run(['build', d, '--out', path.join(d, 'no-runtime')]).status, 3);
  fs.rmSync(d, { recursive: true, force: true });
});

test('samplerNeeds：按 sampler.py 的乐器表与作品声音脚本里引用的乐器名，算出要哪些采样库', () => {
  const d = tmp(), rt = path.join(d, 'rt'), film = path.join(d, 'film');
  fs.mkdirSync(path.join(rt, 'core', 'audio'), { recursive: true });
  fs.mkdirSync(path.join(film, 'music'), { recursive: true });
  fs.writeFileSync(path.join(rt, 'core', 'audio', 'sampler.py'), [
    "ROOT = os.path.join(x, 'instruments')", "V, C, F = 'vsco2ce/', 'vcsl/', 'freepats/'", "VI, VM = C + 'Idio/', C + 'Mem/'", 'REG = {',
    "    'violins':   dict(src=V + 'Strings/x', kind='sus'),", "    'sus_cymbal': dict(src=VI + 'Cymbal', kind='hit'),",
    "    'accordion': dict(src=(F + 'Accordion', 'x'), kind='sus'),", "    'harp':      dict(src=V + 'Harp', kind='dec'),", '}', ''].join('\n'));
  fs.writeFileSync(path.join(film, 'music', 'score.py'), "S.hit('sus_cymbal', 1)\nev = [('violins', 60)]\n");
  assert.deepEqual(samplerNeeds(film, rt), { instruments: ['sus_cymbal', 'violins'], libs: ['vcsl', 'vsco2ce'] });
  fs.rmSync(d, { recursive: true, force: true });
});

test('syAdapter：<base> 指回只读快照、强制 ?render=1、__seek 挂成 render(t) 并在第 0 秒画好后置 READY', () => {
  const html = '<!doctype html><html><head><meta charset="utf-8"><script src="../../lib/core.js"></script></head><body><canvas></canvas></body></html>';
  const out = syAdapter(html, '18-ink');
  const i = out.indexOf('<base href="/cases/vendor/sy-style-100/styles/18-ink/">');
  assert.ok(i > out.indexOf('<head>') && i < out.indexOf('../../lib/core.js'), '<base> 要在第一个相对地址之前');
  assert.ok(out.indexOf('render=1') < out.indexOf('../../lib/core.js'), '?render=1 要在 SY 的 core.js 读 location 之前补上');
  assert.ok(out.indexOf('window.READY=true') > out.indexOf('<canvas>') && out.indexOf('window.READY=true') < out.indexOf('</body>'));
  assert.match(out, /window\.render=function\(t\)\{return window\.__seek\(t\)\}/);
});

test('parse：assets 收集包名，build / sy 只收一个目标', () => {
  assert.deepEqual(parse(['assets', 'instruments-vcsl', 'voice']).packs, ['instruments-vcsl', 'voice']);
  assert.equal(parse(['build', 'out/x', '--timeout', '0']).timeout, 0);
  assert.deepEqual(parse(['sy', '18', '--still', '0.5,2']).still, ['0.5', '2']);
  assert.throws(() => parse(['sy', '18', '--still', 'a']), e => e.exitCode === 2);
});

// ───── 子进程整组结束：超时与 SIGTERM 都不留残留进程（POSIX；Windows 走 taskkill /T，另测） ─────
const hasFfmpeg = ['ffmpeg', 'ffprobe'].every(b => spawnSync(b, ['-version'], { stdio: 'ignore' }).status === 0);
function fakeRestore(script) {
  const d = tmp(), rt = path.join(d, 'rt'), film = path.join(d, 'film');
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'cases/vendor/lock.json'), 'utf8')).repositories.find(x => x.name === 'lemo-opuscar');
  copyLockedFiles(path.join(ROOT, 'cases/vendor/lemo-opuscar'), rt, lock.files);
  const { want, lockSha256 } = nodeModulesPlan(lock, rt);
  for (const [name, version] of Object.entries(want)) {
    const pkg = path.join(rt, 'node_modules', name);
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, version }));
    fs.writeFileSync(path.join(pkg, 'index.js'), 'module.exports = {};');
  }
  fs.mkdirSync(film, { recursive: true });
  fs.writeFileSync(path.join(rt, 'runtime.json'), JSON.stringify({
    commit: lock.commit,
    manifest: manifestOfFiles(lock.files),
    files: lock.files.length,
    node: { mode: 'isolated', lockSha256, integrity: inspectIsolatedInstall(rt, lockSha256) },
    python: { executable: process.execPath, version: 'x' },
  }));
  fs.writeFileSync(path.join(film, 'ARCHIVE-RESTORED.json'), JSON.stringify({ case: 'style-02-watercolor', sourceOnly: false }));
  fs.writeFileSync(path.join(film, 'build.sh'), `LIB=/x\n${script}\n`);
  return { d, rt, film };
}
// pgrep 看的是整台机器：标记带上本进程号（定宽补零，互不为前缀），别的工作树同时跑这组测试时不会把对方的 sleep 当成自己的残留
const sleepMarker = secs => `sleep ${secs}.${String(process.pid).padStart(7, '0')}`;
const alive = marker => spawnSync('pgrep', ['-f', marker], { encoding: 'utf8' }).stdout.trim();
const skipKill = process.platform === 'win32' ? 'POSIX 进程组；Windows 另测' : !hasFfmpeg ? '没有 ffmpeg / ffprobe' : false;

test('build --timeout：超时退出 124，历史脚本整组结束（不留 sleep）', { skip: skipKill }, () => {
  const marker = sleepMarker(47);
  const { d, rt, film } = fakeRestore(`${marker} & ${marker}`);
  try {
    const t0 = Date.now();
    const r = run(['build', film, '--out', rt, '--timeout', '1', '--json']);
    assert.equal(r.status, 124, r.stderr);
    assert.equal(envOf(r).error.code, 'timeout.c-runtime');
    assert.ok(Date.now() - t0 < 15000, '超时后应在几秒内结束');
    assert.equal(alive(marker), '', '超时后历史脚本的子进程应全部结束');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('build 收到 SIGTERM：退出 143，信封照样输出，历史脚本整组结束', { skip: skipKill }, async () => {
  const marker = sleepMarker(53);
  const { d, rt, film } = fakeRestore(`${marker} & ${marker}`);
  try {
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, [TOOL, 'build', film, '--out', rt, '--json'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', x => { out += x; });
    for (let i = 0; i < 100 && !alive(marker); i++) await new Promise(res => setTimeout(res, 100));
    assert.ok(alive(marker), '历史脚本应已在运行');
    child.kill('SIGTERM');
    const code = await new Promise(res => child.on('close', c => res(c)));
    assert.equal(code, 143);
    assert.equal(JSON.parse(out).exitCode, 143);
    await new Promise(res => setTimeout(res, 300));
    assert.equal(alive(marker), '', 'SIGTERM 后历史脚本的子进程应全部结束');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
