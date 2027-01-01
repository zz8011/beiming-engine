// tools/ci/not-on-npm.mjs 回归与反事实单测：
//   1. --prefer-online + 独立空临时缓存目录，且结束后清理临时目录；
//   2. timeout / 网络错误 / 非 E404 严格 fail-closed（绝不返回 0）；
//   3. Windows (win32) 下安全切换为 npm.cmd + shell: true 或 node + npm-cli.js，避免 ENOENT / Node 22 EINVAL。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { checkNotOnNpm, resolveNpmInvocation } from '../../tools/ci/not-on-npm.mjs';

test('not-on-npm：使用 --prefer-online 与独立空临时缓存目录，并在结束（含异常）后清理', () => {
  const seen = [];
  let cachedDuringCall = null;
  const rc = checkNotOnNpm('2.6.0', {
    runner(cmd, args, opts) {
      seen.push({ cmd, args, opts });
      const cacheIdx = args.indexOf('--cache');
      assert.ok(cacheIdx >= 0, '必须传 --cache <临时目录>');
      const cacheDir = args[cacheIdx + 1];
      cachedDuringCall = cacheDir;
      assert.ok(fs.existsSync(cacheDir), '执行期间临时缓存目录应存在');
      assert.equal(fs.readdirSync(cacheDir).length, 0, '临时缓存目录必须为空');
      return { status: 1, stdout: '', stderr: 'npm error code E404', error: null, signal: null };
    },
  });
  assert.equal(rc.code, 0);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].args.includes('--prefer-online'), `必须带 --prefer-online：${JSON.stringify(seen[0].args)}`);
  assert.equal(seen[0].opts.timeout, 30_000, '必须设置显式超时');
  assert.equal(fs.existsSync(cachedDuringCall), false, '完成后必须清理临时缓存目录');

  // runner 抛异常时 finally 也必须清理临时缓存目录
  let leakedDir = null;
  assert.throws(() => checkNotOnNpm('2.6.0', {
    runner(_cmd, args) {
      leakedDir = args[args.indexOf('--cache') + 1];
      throw new Error('boom');
    },
  }), /boom/);
  assert.ok(leakedDir);
  assert.equal(fs.existsSync(leakedDir), false, '异常路径也必须清理临时缓存目录');
});

test('not-on-npm：超时、子进程错误与非 E404 异常严格 fail-closed（绝不返回 0）', () => {
  const cases = [
    { name: 'ETIMEDOUT 且带 E404 文本', res: { status: null, stdout: '', stderr: 'E404', error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), signal: 'SIGTERM' } },
    { name: '仅 signal 终止', res: { status: null, stdout: '', stderr: '', error: null, signal: 'SIGKILL' } },
    { name: 'ENOENT 启动失败', res: { status: null, stdout: '', stderr: '', error: Object.assign(new Error('not found'), { code: 'ENOENT' }), signal: null } },
    { name: 'E503 源异常', res: { status: 1, stdout: '', stderr: 'npm error code E503', error: null, signal: null } },
    { name: '已上架版本', res: { status: 0, stdout: '2.6.0\n', stderr: '', error: null, signal: null }, expectCode: 4 },
  ];
  for (const c of cases) {
    const out = checkNotOnNpm('2.6.0', { runner: () => c.res });
    assert.equal(out.code, c.expectCode ?? 3, `${c.name} 应 fail-closed 返回 ${c.expectCode ?? 3}，实际 ${out.code}`);
  }
  // 注入字符版本串必须被参数校验拒绝
  assert.equal(checkNotOnNpm('2.6.0 & whoami').code, 2);
  assert.equal(checkNotOnNpm('').code, 2);
});

test('not-on-npm：win32 平台优先 npm_execpath(node+npm-cli.js) 或安全回退 npm.cmd(shell:true)，绝不裸调 npm', async () => {
  // 1) 无 npm_execpath：回退 npm.cmd + shell: true（避开 ENOENT 与 Node 22 EINVAL）
  const fallback = resolveNpmInvocation({ platform: 'win32', env: {}, existsSync: () => false });
  assert.equal(fallback.cmd, 'npm.cmd');
  assert.equal(fallback.shell, true);

  // 2) 有合法 npm_execpath：走 process.execPath + npm-cli.js + shell: false
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'not-on-npm-win-'));
  try {
    const fakeCli = path.join(tmp, 'npm-cli.js');
    fs.writeFileSync(fakeCli, '');
    const viaExec = resolveNpmInvocation({
      platform: 'win32',
      env: { npm_execpath: fakeCli },
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      existsSync: p => p === path.resolve(fakeCli),
    });
    assert.equal(viaExec.cmd, 'C:\\Program Files\\nodejs\\node.exe');
    assert.deepEqual(viaExec.args, [path.resolve(fakeCli)]);
    assert.equal(viaExec.shell, false);
  } finally {
    await fsRetryRm(tmp, { recursive: true, force: true });
  }

  // 3) 非 win32：保持 npm + shell: false（兼容 PATH 测试桩）
  const posix = resolveNpmInvocation({ platform: 'linux', env: { npm_execpath: '/some/npm-cli.js' } });
  assert.equal(posix.cmd, 'npm');
  assert.equal(posix.shell, false);
});
