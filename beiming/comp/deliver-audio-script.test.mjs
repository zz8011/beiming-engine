// EXP-PR18-P2-4：已废弃的 opts.audioScript 显式报 usage.bad-argument，不再静默忽略。
// 以前调用方传了混音脚本，deliver 照单全收却根本不执行，交付出来的音轨与预期不符也无从察觉。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CompError, deliver } from './index.mjs';

const isAudioScriptError = (err) => err instanceof CompError && err.code === 'usage.bad-argument' && /audioScript/.test(err.message);

test('EXP-PR18-P2-4：同步路径传 audioScript 立刻抛 usage.bad-argument，并给出迁移提示', () => {
  for (const value of ['/audio/build.sh', '/abs/mix.py', 42, {}, [], false, '']) {
    assert.throws(
      () => deliver({ audioScript: value }),
      (err) => {
        assert.ok(isAudioScriptError(err), `audioScript=${JSON.stringify(value)} 应报 usage.bad-argument：${err?.code} ${err?.message}`);
        assert.match(err.hint ?? '', /tracks/);
        return true;
      },
    );
  }
});

test('EXP-PR18-P2-4：sinkFactory 异步路径同样拒绝 audioScript', async () => {
  await assert.rejects(
    () => deliver({ sinkFactory: () => ({}), audioScript: '/audio/build.sh' }),
    isAudioScriptError,
  );
});

test('EXP-PR18-P2-4：undefined 与 null 照旧放行（不算显式传参）', () => {
  for (const value of [undefined, null]) {
    let caught;
    try { deliver({ audioScript: value }); } catch (err) { caught = err; }
    assert.ok(!isAudioScriptError(caught), `audioScript=${String(value)} 不应触发 audioScript 报错：${caught?.message}`);
  }
  // 完全不传 audioScript 也不触发。
  let caught;
  try { deliver({}); } catch (err) { caught = err; }
  assert.ok(!isAudioScriptError(caught), caught?.message);
});
