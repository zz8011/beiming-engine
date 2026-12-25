// tests/ci/helpers.mjs removeTempDir 清理边界正负向确定性单测。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fsRetryRmSync } from '../../core/foundation/atomic-fs.mjs';
import { WIN32_RM_RETRY_DELAYS_MS, removeTempDir } from './helpers.mjs';

const mkErr = code => Object.assign(new Error(`simulated ${code}`), { code });

test('removeTempDir: win32 遇 EPERM/EBUSY/ENOTEMPTY 先失败后恢复成功且退避总时长有界', () => {
  const totalBudget = WIN32_RM_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
  assert.ok(totalBudget > 0 && totalBudget <= 500, `win32 重试总等待应 <= 500ms，实际 ${totalBudget}ms`);
  for (const code of ['EPERM', 'EBUSY', 'ENOTEMPTY']) {
    let calls = 0;
    const sleeps = [], cleared = [];
    removeTempDir(path.join(os.tmpdir(), 'bm-ci-demo'), {
      platform: 'win32',
      rmSync: (_dir, opts) => {
        assert.deepEqual(opts, { recursive: true, force: true });
        if (++calls <= 2) throw mkErr(code);
      },
      sleepSync: ms => sleeps.push(ms),
      clearReadonly: d => cleared.push(d),
    });
    assert.equal(calls, 3, `${code} 失败 2 次后第 3 次应成功`);
    assert.deepEqual(sleeps, [...WIN32_RM_RETRY_DELAYS_MS.slice(0, 2)]);
    assert.equal(cleared.length, 2);
  }
});

test('removeTempDir: POSIX 下遇 EPERM/EBUSY 严格零重试立即原样上抛', () => {
  for (const platform of ['linux', 'darwin']) {
    for (const code of ['EPERM', 'EBUSY']) {
      let calls = 0, sleeps = 0, cleared = 0;
      const expected = mkErr(code);
      assert.throws(() => removeTempDir('/tmp/bm-ci-posix', {
        platform,
        rmSync: () => { calls += 1; throw expected; },
        sleepSync: () => { sleeps += 1; },
        clearReadonly: () => { cleared += 1; },
      }), err => err === expected);
      assert.equal(calls, 1, `${platform}/${code} 必须严格零重试`);
      assert.equal(sleeps, 0);
      assert.equal(cleared, 0);
    }
  }
});

test('removeTempDir: win32 非瞬态错零重试立即上抛；瞬态错耗尽重试上限原样上抛', () => {
  for (const err of [mkErr('EINVAL'), mkErr('EACCES'), new Error('plain')]) {
    let calls = 0, sleeps = 0, cleared = 0;
    assert.throws(() => removeTempDir(path.join(os.tmpdir(), 'bm-ci-nontransient'), {
      platform: 'win32',
      rmSync: () => { calls += 1; throw err; },
      sleepSync: () => { sleeps += 1; },
      clearReadonly: () => { cleared += 1; },
    }), e => e === err);
    assert.equal(calls, 1);
    assert.equal(sleeps, 0);
    assert.equal(cleared, 0);
  }
  let calls = 0;
  const sleeps = [];
  const lastErr = mkErr('EPERM');
  assert.throws(() => removeTempDir(path.join(os.tmpdir(), 'bm-ci-exhaust'), {
    platform: 'win32',
    rmSync: () => { calls += 1; throw lastErr; },
    sleepSync: ms => sleeps.push(ms),
    clearReadonly: () => {},
  }), e => e === lastErr);
  assert.equal(calls, WIN32_RM_RETRY_DELAYS_MS.length + 1);
  assert.deepEqual(sleeps, [...WIN32_RM_RETRY_DELAYS_MS]);
});

test('removeTempDir: win32 重试前解除真实只读文件位且不跟踪符号链接', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-ci-ro-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-ci-out-'));
  try {
    const roFile = path.join(dir, 'obj');
    const outFile = path.join(outside, 'keep');
    fs.writeFileSync(roFile, 'x');
    fs.chmodSync(roFile, 0o444);
    fs.writeFileSync(outFile, 'keep');
    fs.chmodSync(outFile, 0o444);
    try { fs.symlinkSync(outside, path.join(dir, 'link')); } catch { /* 无符号链接权限的环境跳过链接子断言 */ }
    let calls = 0;
    removeTempDir(dir, {
      platform: 'win32',
      sleepSync: () => {},
      rmSync: (target, opts) => {
        if (++calls === 1) throw mkErr('EPERM');
        assert.equal((fs.statSync(roFile).mode & 0o200) !== 0, true, '重试前应解除只读位');
        fs.rmSync(target, opts);
      },
    });
    assert.equal(calls, 2);
    assert.equal(fs.existsSync(dir), false);
    if (process.platform !== 'win32') assert.equal(fs.statSync(outFile).mode & 0o222, 0, '不得顺符号链接修改外部文件权限');
  } finally {
    try { fs.chmodSync(path.join(outside, 'keep'), 0o666); } catch { /* 清理 */ }
    fsRetryRmSync(outside, { recursive: true, force: true });
    fsRetryRmSync(dir, { recursive: true, force: true });
  }
});
