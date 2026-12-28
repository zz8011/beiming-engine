// GPU 帧采集致命错误快速失败、多帧退订防泄漏与超采样锁镜回归测试（engine/render/lib/yuv.mjs）
//   node --test tests/render/yuv-fatal-error.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { captureGpuFrame, exposureTimes, shotLock } from '../../engine/render/lib/yuv.mjs';
import { RenderError } from '../../engine/render/lib/errors.mjs';
// 有致命错误后立刻返回的墙钟上界：不和别的测试同时跑，在所有并发测试之后单独跑（tools/run-tests.mjs 的串行阶段）
export const BEIMING_TEST_SERIAL = '致命错误后立刻返回的墙钟上界';

/** 构造与 openFilm 同口径的模拟 film：包含 fatal / failed / check 与可定制的 page.evaluate */
function makeMockFilm(evaluateImpl, { trackThen = false, omitFailed = false } = {}) {
  let fatal = null;
  let rejectFailed;
  const failed = omitFailed ? undefined : new Promise((_, reject) => { rejectFailed = reject; });
  let thenCalls = 0;
  if (failed) {
    failed.catch(() => {});
    if (trackThen) {
      const origThen = failed.then.bind(failed);
      failed.then = (...args) => {
        thenCalls++;
        return origThen(...args);
      };
    }
  }
  const fail = err => {
    if (!fatal) {
      fatal = err;
      rejectFailed?.(err);
    }
  };
  const check = () => {
    if (fatal) throw fatal;
  };
  return {
    film: {
      page: { evaluate: evaluateImpl },
      failed,
      check,
    },
    fail,
    get thenCalls() { return thenCalls; },
  };
}

test('captureGpuFrame（yuv420 单样本）：render(t) 异步抛错且不 resolve 时立刻以致命错误退出而非空等到超时', async () => {
  const { film, fail } = makeMockFilm(() => new Promise(() => {}));
  const fatalErr = new RenderError('failure.page-error', '页面错误：异步未捕获异常');
  const trigger = setTimeout(() => fail(fatalErr), 25);
  const t0 = Date.now();
  try {
    await assert.rejects(
      () => captureGpuFrame(film, 0, { w: 64, h: 64, format: 'yuv420', samples: 1, timeoutMs: 1200, where: '第 0 帧' }),
      e => e instanceof RenderError && e.code === 'failure.page-error' && e.exitCode === 1,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 600, `应在致命错误后立刻返回，实际耗时 ${elapsed}ms`);
  } finally {
    clearTimeout(trigger);
  }
});

test('captureGpuFrame（samples=4 超采样及两阶段 afterFirstSample）：致命页面错误在各阶段均立刻以 exit 1 退出，不等 timeoutMs * samples', async t => {
  await t.test('单阶段超采样（无 afterFirstSample）', async () => {
    const { film, fail } = makeMockFilm(() => new Promise(() => {}));
    const fatalErr = new RenderError('failure.page-error', '页面错误：超采样异步异常');
    const trigger = setTimeout(() => fail(fatalErr), 25);
    const t0 = Date.now();
    try {
      await assert.rejects(
        () => captureGpuFrame(film, 0.25, { w: 64, h: 64, format: 'png', samples: 4, timeoutMs: 400, where: '第 6 帧' }),
        e => e instanceof RenderError && e.code === 'failure.page-error' && e.exitCode === 1,
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 600, `不应空等 timeoutMs*samples（1600ms），实际耗时 ${elapsed}ms`);
    } finally {
      clearTimeout(trigger);
    }
  });

  await t.test('两阶段超采样：first 阶段触发致命错误', async () => {
    const { film, fail } = makeMockFilm(() => new Promise(() => {}));
    const fatalErr = new RenderError('failure.page-error', '页面错误：首样本阶段异常');
    const trigger = setTimeout(() => fail(fatalErr), 25);
    const t0 = Date.now();
    try {
      await assert.rejects(
        () => captureGpuFrame(film, 0.25, {
          w: 64, h: 64, format: 'yuv420', samples: 4, timeoutMs: 400,
          afterFirstSample: async () => {},
        }),
        e => e instanceof RenderError && e.code === 'failure.page-error' && e.exitCode === 1,
      );
      assert.ok(Date.now() - t0 < 600);
    } finally {
      clearTimeout(trigger);
    }
  });

  await t.test('两阶段超采样：afterFirstSample 等待期间触发致命错误', async () => {
    const { film, fail } = makeMockFilm(async (_fn, arg) => {
      if (arg.phase === 'first') return undefined;
      return { faults: 0, b64: Buffer.from([1, 2, 3, 4]).toString('base64') };
    });
    const fatalErr = new RenderError('failure.page-crash', '页面崩溃');
    const trigger = setTimeout(() => fail(fatalErr), 25);
    const t0 = Date.now();
    try {
      await assert.rejects(
        () => captureGpuFrame(film, 0.25, {
          w: 64, h: 64, format: 'yuv420', samples: 4, timeoutMs: 400,
          afterFirstSample: () => new Promise(() => {}),
        }),
        e => e instanceof RenderError && e.code === 'failure.page-crash' && e.exitCode === 1,
      );
      assert.ok(Date.now() - t0 < 600);
    } finally {
      clearTimeout(trigger);
    }
  });

  await t.test('两阶段超采样：remaining 阶段触发致命错误', async () => {
    const { film, fail } = makeMockFilm(async (_fn, arg) => {
      if (arg.phase === 'first') return undefined;
      return new Promise(() => {});
    });
    const fatalErr = new RenderError('failure.page-error', '页面错误：后续样本异常');
    const trigger = setTimeout(() => fail(fatalErr), 25);
    const t0 = Date.now();
    try {
      await assert.rejects(
        () => captureGpuFrame(film, 0.25, {
          w: 64, h: 64, format: 'yuv420', samples: 4, timeoutMs: 400,
          afterFirstSample: async () => {},
        }),
        e => e instanceof RenderError && e.code === 'failure.page-error' && e.exitCode === 1,
      );
      assert.ok(Date.now() - t0 < 600);
    } finally {
      clearTimeout(trigger);
    }
  });
});

test('超时回调与 catch 路径优先调用 film.check()，无致命错误时保持 timeout.frame（exit 124）与 abort 语义', async () => {
  // 1) 无 film.failed 但超时前已发生致命错误：超时回调与 catch 须返回该致命错误，不被 timeout.frame 覆盖
  const { film: noFailedFilm, fail: failNoFailed } = makeMockFilm(() => new Promise(() => {}), { omitFailed: true });
  const fatalErr = new RenderError('failure.page-error', '页面错误：超时前已记录');
  const trigger = setTimeout(() => failNoFailed(fatalErr), 20);
  try {
    await assert.rejects(
      () => captureGpuFrame(noFailedFilm, 0, { w: 64, h: 64, format: 'yuv420', samples: 1, timeoutMs: 80 }),
      e => e instanceof RenderError && e.code === 'failure.page-error' && e.exitCode === 1,
    );
  } finally {
    clearTimeout(trigger);
  }

  // 2) 真正卡死且无致命错误：仍然返回 timeout.frame（exit 124）
  const { film: hangFilm } = makeMockFilm(() => new Promise(() => {}));
  await assert.rejects(
    () => captureGpuFrame(hangFilm, 0, { w: 64, h: 64, format: 'yuv420', samples: 1, timeoutMs: 60, where: '卡死帧' }),
    e => e instanceof RenderError && e.code === 'timeout.frame' && e.exitCode === 124,
  );

  // 3) AbortSignal 中止优先且收尾清理监听
  const ac = new AbortController();
  const abortReason = new RenderError('signal.sigterm', '收到 SIGTERM');
  const { film: abortFilm } = makeMockFilm(() => new Promise(() => {}));
  const abortTimer = setTimeout(() => ac.abort(abortReason), 20);
  try {
    await assert.rejects(
      () => captureGpuFrame(abortFilm, 0, { w: 64, h: 64, format: 'yuv420', samples: 1, timeoutMs: 1000, signal: ac.signal }),
      e => e === abortReason && e.exitCode === 143,
    );
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0, '中止后应移除 abort 监听');
  } finally {
    clearTimeout(abortTimer);
  }
});

test('多帧渲染无内存泄漏：同一个 film.failed 仅挂接一次 .then，每帧结束后退订且不累积 abort 监听', async () => {
  const payload = Buffer.from([0x10, 0x20, 0x30, 0x40, 0x50, 0x60]);
  const b64 = payload.toString('base64');
  let hangNext = false;
  const mock = makeMockFilm(async () => {
    if (hangNext) return new Promise(() => {});
    return { faults: 0, b64 };
  }, { trackThen: true });
  const { film, fail } = mock;

  const ac = new AbortController();
  for (let i = 0; i < 200; i++) {
    const buf = await captureGpuFrame(film, i / 24, {
      w: 2, h: 2, format: 'yuv420', samples: i % 2 === 0 ? 1 : 4, timeoutMs: 1000, signal: ac.signal,
    });
    assert.deepEqual(buf, payload);
  }
  assert.equal(mock.thenCalls, 1, '同一个 film.failed 跨 200 帧只能挂接一次 .then，不得每帧追加反应链');
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0, '200 帧后 abort 监听计数必须归零');

  // 第 201 帧卡住后触发致命错误：订阅仍然生效，仅唤醒当前活跃帧
  hangNext = true;
  const fatalErr = new RenderError('failure.page-error', '页面错误：第 201 帧异步异常');
  const trigger = setTimeout(() => fail(fatalErr), 20);
  try {
    await assert.rejects(
      () => captureGpuFrame(film, 200 / 24, { w: 2, h: 2, format: 'yuv420', samples: 4, timeoutMs: 1000, signal: ac.signal }),
      e => e instanceof RenderError && e.code === 'failure.page-error' && e.exitCode === 1,
    );
  } finally {
    clearTimeout(trigger);
  }
  assert.equal(mock.thenCalls, 1, '失败帧结束后也不得重复挂接 .then');
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0, '失败帧结束后 abort 监听计数必须归零');

  // 另一实例 film2 的致命错误与 film 相互独立
  const mock2 = makeMockFilm(async () => ({ faults: 0, b64 }), { trackThen: true });
  const buf2 = await captureGpuFrame(mock2.film, 0, { w: 2, h: 2, format: 'yuv420', samples: 1, timeoutMs: 1000 });
  assert.deepEqual(buf2, payload);
  assert.equal(mock2.thenCalls, 1);
  mock2.fail(new RenderError('failure.page-error', '页面错误：film2'));
  await assert.rejects(
    () => captureGpuFrame(mock2.film, 1 / 24, { w: 2, h: 2, format: 'yuv420', samples: 1, timeoutMs: 1000 }),
    e => e instanceof RenderError && e.code === 'failure.page-error',
  );
});

test('保护超采样选镜依据（shotLock 与 lock 透传）及正常返回字节不变', async () => {
  // 1) shotLock 规则：同帧率给 { frame }，异帧率或按秒给 { start }，均缺给 null
  assert.deepEqual(shotLock({ frame: 12, fps: 24, pageFps: 24 }), { frame: 12 });
  assert.deepEqual(shotLock({ frame: 12, fps: 24, pageFps: null }), { frame: 12 });
  assert.deepEqual(shotLock({ frame: 12, fps: 30, pageFps: 24 }), { start: 12 / 30 });
  assert.deepEqual(shotLock({ frame: null, start: 1.5, fps: 24, pageFps: 24 }), { start: 1.5 });
  assert.equal(shotLock({ fps: 24, pageFps: 24 }), null);

  // 2) captureGpuFrame 单阶段与两阶段均原样透传 lock 和 exposureTimes，且返回字节逐字节一致
  const expectedBytes = Buffer.from([16, 128, 235, 16, 128, 240]);
  const calls = [];
  const { film } = makeMockFilm(async (_fn, arg) => {
    calls.push({ phase: arg.phase ?? 'all', times: arg.times, lock: arg.lock, format: arg.format, w: arg.w, h: arg.h });
    if (arg.phase === 'first') return undefined;
    return { faults: 0, b64: expectedBytes.toString('base64') };
  });

  const lockSame = shotLock({ frame: 12, fps: 24, pageFps: 24 });
  const t = 12 / 24;
  const expectedTimes = exposureTimes(t, 4, 0.5, 24, 10);

  const out1 = await captureGpuFrame(film, t, {
    w: 2, h: 2, format: 'yuv420', samples: 4, shutter: 0.5, fps: 24, dur: 10, lock: lockSame,
  });
  assert.deepEqual(out1, expectedBytes);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].lock, { frame: 12 });
  assert.deepEqual(calls[0].times, expectedTimes);

  // 两阶段（含 afterFirstSample）同样把 lock 交给 first 和 remaining 两个阶段
  calls.length = 0;
  const order = [];
  const lockDiff = shotLock({ frame: 12, fps: 30, pageFps: 24 });
  const out2 = await captureGpuFrame(film, 12 / 30, {
    w: 2, h: 2, format: 'png', samples: 4, shutter: 0.5, fps: 30, dur: 10, lock: lockDiff,
    afterFirstSample: async () => { order.push('afterFirstSample'); },
  });
  assert.deepEqual(out2, expectedBytes);
  assert.deepEqual(order, ['afterFirstSample']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].phase, 'first');
  assert.equal(calls[1].phase, 'remaining');
  assert.deepEqual(calls[0].lock, { start: 12 / 30 });
  assert.deepEqual(calls[1].lock, { start: 12 / 30 });
  assert.deepEqual(calls[0].times, calls[1].times);

  // faults > 0 仍抛 failure.context-lost
  const { film: faultFilm } = makeMockFilm(async () => ({ faults: 1, b64: expectedBytes.toString('base64') }));
  await assert.rejects(
    () => captureGpuFrame(faultFilm, 0, { w: 2, h: 2, format: 'yuv420', samples: 1 }),
    e => e instanceof RenderError && e.code === 'failure.context-lost' && e.exitCode === 1,
  );
  // 提示按这一页实际用的图形后端给
  faultFilm.info = { angle: 'default' };
  await assert.rejects(
    () => captureGpuFrame(faultFilm, 0, { w: 2, h: 2, format: 'yuv420', samples: 1 }),
    e => /BEIMING_ANGLE=vulkan/.test(e.hint) === (process.platform !== 'darwin'),
  );
});
