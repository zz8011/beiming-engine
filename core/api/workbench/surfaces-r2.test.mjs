// PR #110 R2 增量返工：仅清零 4 条阻塞 P1 的纯内存零 DOM 回归单测（先红后绿）。
// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { rebaseOverlay } from './rebase.mjs';
import { applyOverlayParam, createProbeController } from './surface-probe.mjs';

const okRes = (status = 200, data = { ok: true }) => ({ ok: status < 300, status, json: async () => data });

function fakeTimers() {
  const timers = new Map();
  let n = 1;
  return {
    set(fn) { timers.set(n++, fn); return n - 1; },
    clear(id) { timers.delete(id); },
    async fire() { const fns = [...timers.values()]; timers.clear(); for (const fn of fns) await fn(); },
  };
}

// 把「永久挂起」变成可判定的超时失败，避免基线缺失 settle 时卡死测试进程。
async function settle(p, ms = 100) {
  let t;
  try {
    return await Promise.race([
      p,
      new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`Promise 未在 ${ms}ms 内 settle`)), ms); }),
    ]);
  } finally {
    clearTimeout(t);
  }
}

function gatedCommitCtl(putBody) {
  let release;
  const gate = new Promise((r) => { release = r; });
  const fetchImpl = async (_url, init = {}) => (init.method === 'PUT' ? (await gate, okRes(200, putBody)) : okRes(200));
  return { ctl: createProbeController({ filmId: 'f1', shotId: 's01', baseRev: 1, fetchImpl }), release };
}

test('P1-1a commit 在途编辑：新增/覆写 op 不被 PUT 200 清空', async () => {
  const { ctl, release } = gatedCommitCtl({ rev: 3 });
  applyOverlayParam(ctl.overlay, 'shots/s01/cards/c1/params/alpha', 1);
  const p = ctl.commit({ latestRev: 2, historyRevs: [{ rev: 2, ops: [] }] });
  applyOverlayParam(ctl.overlay, 'shots/s01/cards/c1/params/beta', 2);
  applyOverlayParam(ctl.overlay, 'shots/s01/cards/c1/params/alpha', 99);
  release();
  await p;
  const m = new Map(ctl.overlay.ops.map((op) => [op.path, op]));
  assert.equal(ctl.overlay.baseRev, 3);
  assert.ok(m.has('shots/s01/cards/c1/params/beta'), '在途新增 beta 应保留');
  assert.equal(m.get('shots/s01/cards/c1/params/alpha')?.value, 99, '在途覆写 alpha=99 应保留');
});

test('P1-1b commit 跨镜切镜：PUT 200 不覆写新镜头 baseRev/ops', async () => {
  const { ctl, release } = gatedCommitCtl({ rev: 5 });
  applyOverlayParam(ctl.overlay, 'shots/s01/cards/c1/params/alpha', 1);
  const p = ctl.commit({ latestRev: 2, historyRevs: [{ rev: 2, ops: [] }] });
  ctl.selectShot({ shotId: 's02', baseRev: 10 });
  release();
  await p;
  assert.equal(ctl.overlay.shotId, 's02');
  assert.equal(ctl.overlay.baseRev, 10, '新镜头 baseRev 不得被旧镜头 200 rev 覆写');
  assert.deepEqual(ctl.overlay.ops, []);
});

test('P1-2 防抖取消 settle：连发 setParam/dispose 均 resolve 不挂起', async () => {
  const t = fakeTimers();
  const mk = () => createProbeController({ filmId: 'f1', shotId: 's01', baseRev: 1, fetchImpl: async () => okRes(200), setTimeoutImpl: t.set, clearTimeoutImpl: t.clear });
  const a = mk();
  const p1 = a.setParam('shots/s01/cards/c1/params/a', 1);
  const p2 = a.setParam('shots/s01/cards/c1/params/b', 2);
  assert.deepEqual(await settle(p1), { aborted: true, debounced: true }, '连发取消的前一个防抖 Promise 应 settle');
  a.dispose();
  assert.deepEqual(await settle(p2), { aborted: true, debounced: true }, 'dispose 取消的防抖 Promise 应 settle');
  const b = mk();
  const p3 = b.setParam('shots/s01/cards/c1/params/c', 3);
  await t.fire();
  const r = await settle(p3);
  assert.equal(r.ok, true, '未取消的防抖仍应正常触发');
  assert.equal(r.aborted, undefined);
});

test('P1-3a 删除镜头规范化：`/s01/` 与 `shots/s01` 一致识别为已删', () => {
  const r = rebaseOverlay({ baseRev: 1, latestRev: 2, shotId: '/s01/', overlayOps: [], historyRevs: [{ rev: 2, ops: [{ op: 'remove', path: 'shots/s01' }] }] });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'CONFLICT_REV');
  assert.equal(r.shotDeleted, true, '`/s01/` 镜头应被识别为已删');
});

test('P1-3b 缺失历史 Fail-Closed：缺版本/非法 rev 均 409 historyIncomplete', () => {
  for (const historyRevs of [[], [{ rev: 2, ops: [] }, { rev: 4, ops: [] }], [{ rev: 'x', ops: [] }]]) {
    const r = rebaseOverlay({ baseRev: 1, latestRev: 3, shotId: 's01', overlayOps: [{ op: 'set', path: 'shots/s01/cards/c1/params/a', value: 1 }], historyRevs });
    assert.equal(r.ok, false, `historyRevs=${JSON.stringify(historyRevs)} 必须 Fail-Closed`);
    assert.equal(r.status, 409);
    assert.equal(r.code, 'CONFLICT_REV');
    assert.equal(r.historyIncomplete, true);
  }
  const okr = rebaseOverlay({ baseRev: 1, latestRev: 3, shotId: 's01', overlayOps: [{ op: 'set', path: 'shots/s01/cards/c1/params/a', value: 1 }], historyRevs: [{ rev: 2, ops: [] }, { rev: 3, ops: [] }] });
  assert.equal(okr.ok, true, '完整历史仍应成功');
  assert.equal(okr.rebased, true);
});

test('P1-4 慢 res.json() 二次 seq 校验：过期 probe 不倒灌', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let n = 0;
  const results = [];
  const fetchImpl = async (_url, init = {}) => {
    if (init.method !== 'POST') return okRes(200, { rev: 2 });
    n += 1;
    return n === 1 ? { ok: true, status: 200, json: async () => { await gate; return { probe: 'stale' }; } } : okRes(200, { probe: 'fresh' });
  };
  const ctl = createProbeController({ filmId: 'f1', shotId: 's01', baseRev: 1, fetchImpl, onProbeResult: (r) => results.push(r) });
  const p1 = ctl.dispatchProbe();
  await new Promise((r) => setTimeout(r, 0));
  const p2 = ctl.dispatchProbe();
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, { aborted: true, seq: 1 }, '慢返回的过期 probe 应 aborted');
  assert.equal(r2.ok, true);
  assert.equal(ctl.stats.probeCompletedCount, 1, '只有最新 probe 计入 completed');
  assert.deepEqual(results.map((r) => r.seq), [2], 'onProbeResult 不得收到过期 probe');
});
