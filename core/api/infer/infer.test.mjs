// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInferCas } from './cas.mjs';
import { createInferGateway, isLoopbackEndpoint, signSpendApproval } from './gateway.mjs';
import { CoreError } from '../../kernel/errors.mjs';

test('CAS caches results with content lock and rejects tampered blobs with VERIFY_DIGEST_MISMATCH', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-infer-cas-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const cas = createInferCas({ cacheDir: dir });
  let calls = 0;
  const key = { kind: 'paint', provider: 'local-proc', prompt: 'brushed steel' };

  const first = await cas.getOrCompute(key, async () => {
    calls += 1;
    return { albedo: 'metal_01.png', roughness: 0.25 };
  }, { kind: 'paint', provider: 'local-proc' });
  assert.equal(first.cached, false);
  assert.equal(calls, 1);

  const second = await cas.getOrCompute(key, async () => {
    calls += 1;
    return { albedo: 'should-not-run.png' };
  });
  assert.equal(second.cached, true);
  assert.equal(calls, 1);
  assert.deepEqual(second.payload, first.payload);

  // 篡改磁盘缓存文件 -> 命中内容锁校验，抛 VERIFY_DIGEST_MISMATCH
  const blobPath = path.join(dir, 'blobs', `${first.digest}.json`);
  await fs.writeFile(blobPath, JSON.stringify({ albedo: 'tampered.png' }), 'utf8');
  await assert.rejects(
    () => cas.get(first.digest),
    (err) => err instanceof CoreError && err.code === 'VERIFY_DIGEST_MISMATCH' && err.httpStatus === 422,
  );
});

test('InferGateway routes $0 local-first, attaches D11 attribution, and blocks non-loopback local SSRF', async () => {
  assert.equal(isLoopbackEndpoint('http://127.0.0.1:8188'), true);
  assert.equal(isLoopbackEndpoint('http://localhost:8188'), true);
  assert.equal(isLoopbackEndpoint('https://evil.example/api'), false);

  assert.throws(
    () => createInferGateway({
      providers: [{ id: 'bad-local', tier: 'local', endpoint: 'https://remote.example', invoke: async () => ({}) }],
    }),
    (err) => err instanceof CoreError && err.code === 'INVALID_VALUE',
  );

  let localCalls = 0;
  let cloudCalls = 0;
  const gw = createInferGateway({
    providers: [
      { id: 'cloud-paint', kinds: ['paint'], tier: 'cloud', costUsd: 0.12, model: 'cloud-v1', invoke: async () => { cloudCalls += 1; return { url: 'cloud' }; } },
      { id: 'local-comfy', kinds: ['paint'], tier: 'local', costUsd: 0, endpoint: 'http://127.0.0.1:8188', model: 'comfy-local', invoke: async () => { localCalls += 1; return { map: 'pbr.ktx2' }; } },
    ],
  });

  // 默认路由强制选 $0 本地提供方
  const r1 = await gw.infer({ kind: 'paint', prompt: 'cyber core' });
  assert.equal(r1.provider, 'local-comfy');
  assert.equal(r1.cached, false);
  assert.equal(r1.attribution.aiGenerated, true);
  assert.equal(r1.attribution.costUsd, 0);
  assert.equal(localCalls, 1);
  assert.equal(cloudCalls, 0);

  // 同请求命中 CAS，0 额外调用
  const r2 = await gw.infer({ kind: 'paint', prompt: 'cyber core' });
  assert.equal(r2.cached, true);
  assert.equal(localCalls, 1);
});

test('InferGateway enforces D08 human spend approval on paid cloud providers and honors AbortSignal', async () => {
  const gw = createInferGateway({
    providers: [
      { id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08, invoke: async () => ({ score: 0.92 }) },
    ],
  });

  // 无审批拒绝 -> AUTH_SPEND_APPROVAL_REQUIRED (403/4)
  await assert.rejects(
    () => gw.infer({ kind: 'review', provider: 'cloud-review', prompt: 'check shot 1' }),
    (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED' && err.httpStatus === 403 && err.exitCode === 4,
  );

  // Agent 自签拒绝
  await assert.rejects(
    () => gw.infer(
      { kind: 'review', provider: 'cloud-review', prompt: 'check shot 1' },
      { spendApproval: { signedBy: 'agent', quote: 'auto', reviewer: 'bot', maxCostUsd: 1 } },
    ),
    (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED',
  );

  // 额度不足拒绝
  await assert.rejects(
    () => gw.infer(
      { kind: 'review', provider: 'cloud-review', prompt: 'check shot 1' },
      { spendApproval: { signedBy: 'human', quote: 'limit 5c', reviewer: 'director', maxCostUsd: 0.05 } },
    ),
    (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED',
  );

  // 人类签署且额度足够 -> 放行
  const ok = await gw.infer(
    { kind: 'review', provider: 'cloud-review', prompt: 'check shot 1' },
    { spendApproval: { signedBy: 'human', decision: 'approve', quote: 'approve cloud review', reviewer: 'director', maxCostUsd: 0.5 } },
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.output.score, 0.92);
  assert.equal(ok.attribution.costUsd, 0.08);

  // AbortSignal 立即中断
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => gw.infer({ kind: 'review', provider: 'cloud-review', prompt: 'abort me' }, { signal: ac.signal }),
    (err) => err instanceof CoreError && err.code === 'ABORTED',
  );
});

// D08 花费审批闸：严格白名单签署、必填 maxCostUsd 与 decision="approve"，并校验归属/签名/审批文件。
test('PR70-P2-1: D08 花费审批闸 Fail-Closed，非人类签署身份一律 AUTH_SPEND_APPROVAL_REQUIRED', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-infer-approval-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const gw = createInferGateway({
    providers: [{ id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08, invoke: async () => ({ score: 0.92 }) }],
  });
  const forged = [
    { quote: 'auto', reviewer: 'bot', decision: 'approve', maxCostUsd: 1 },
    { signedBy: 'bot', decision: 'approve', quote: 'auto', reviewer: 'bot', maxCostUsd: 1 },
    { signedBy: 'CI-RUNNER', decision: 'approve', quote: 'auto', reviewer: 'ci', maxCostUsd: 1 },
    { signedBy: 'human', actor: 'agent', decision: 'approve', quote: 'x', reviewer: 'director', maxCostUsd: 1 },
    { signedBy: 'Human', decision: 'approve', quote: 'x', reviewer: 'director', maxCostUsd: 1 },
    { signedBy: 'human', decision: 'approve', quote: 'no-cap', reviewer: 'director' },
    { signedBy: 'human', decision: 'approve', quote: 'nan-cap', reviewer: 'director', maxCostUsd: Number.NaN },
    { signedBy: 'human', decision: 'approve', quote: 'neg-cap', reviewer: 'director', maxCostUsd: -1 },
    { signedBy: 'human', quote: 'missing-decision', reviewer: 'director', maxCostUsd: 1 },
    { signedBy: 'human', decision: 'reject', quote: 'denied', reviewer: 'director', maxCostUsd: 1 },
    { signedBy: 'human', decision: 'approve', status: 'rejected', quote: 'bad-status', reviewer: 'director', maxCostUsd: 1 },
  ];
  for (const spendApproval of forged) {
    await assert.rejects(
      () => gw.infer({ kind: 'review', provider: 'cloud-review', prompt: 'forged' }, { spendApproval }),
      (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED',
      `必须拒绝非法审批: ${JSON.stringify(spendApproval)}`,
    );
  }
  const ok = await gw.infer(
    { kind: 'review', provider: 'cloud-review', prompt: 'forged' },
    { spendApproval: { signedBy: 'human', actor: 'human', decision: 'approve', quote: 'ok', reviewer: 'director', maxCostUsd: 1 } },
  );
  assert.equal(ok.ok, true);

  const secret = 'srv-test-hmac-key';
  const baseRec = {
    approvalId: 'apr_01', filmId: 'f_owned', kind: 'spend', decision: 'approve', status: 'approved',
    signedBy: 'human', reviewer: 'director', quote: 'approved', maxCostUsd: 1.5,
  };
  const signedRec = { ...baseRec, signature: signSpendApproval(baseRec, secret) };
  await fs.writeFile(path.join(dir, 'spend-apr_01.json'), JSON.stringify(baseRec), 'utf8');
  const strictGw = createInferGateway({
    providers: [{ id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08, invoke: async () => ({ score: 0.99 }) }],
    approvalSecret: secret, approvalsDir: dir,
  });
  const isSpendRefusal = (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED';
  await assert.rejects(() => strictGw.infer({ kind: 'review', filmId: 'f_other', provider: 'cloud-review', prompt: 'p1' }, { spendApproval: signedRec }), isSpendRefusal);
  await assert.rejects(() => strictGw.infer({ kind: 'review', filmId: 'f_owned', provider: 'cloud-review', prompt: 'p2' }, { spendApproval: { ...signedRec, signature: '0'.repeat(64) } }), isSpendRefusal);
  assert.equal((await strictGw.infer({ kind: 'review', filmId: 'f_owned', provider: 'cloud-review', prompt: 'p3' }, { spendApproval: signedRec })).ok, true);
});

// CAS 边界校验：digest 仅接受 64 位小写 hex，阻断 cacheDir 路径穿越。
test('PR70-P2-2: CAS get/put 边界校验 digest 为 /^[0-9a-f]{64}$/，含 ../ 的 digest 不得穿越 cacheDir', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-infer-cas-digest-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const cacheDir = path.join(base, 'cache');
  const cas = createInferCas({ cacheDir });
  const good = cas.computeRequestDigest({ kind: 'paint', prompt: 'digest-guard' });
  const bad = [`../${good}`, `../../escape-${good}`, good.toUpperCase(), good.slice(0, 63), `${good}0`, '__proto__', '', null, 42];
  for (const digest of bad) {
    const isBad = (err) => err instanceof CoreError && err.code === 'INVALID_ARGUMENT' && err.path === '/infer/cas/digest';
    await assert.rejects(() => cas.get(digest), isBad, `get(${String(digest)}) 必须拒收`);
    await assert.rejects(() => cas.put(digest, { injected: true }), isBad, `put(${String(digest)}) 必须拒收`);
  }
  assert.equal((await cas.get(good)), null, '合法 digest 未写入时返回 null');
  await cas.put(good, { v: 1 });
  assert.deepEqual((await cas.get(good)).payload, { v: 1 }, '合法 digest 读写不受影响');
  assert.deepEqual(await fs.readdir(base), ['cache'], '非法 digest 不得在 cacheDir 之外落任何文件');
  assert.equal(JSON.stringify(await cas.readLockManifest()).includes('__proto__'), false);
});

// acquireLock 抛错时清理 inFlight，保证同 digest 后续调用可重新计算。
test('PR70-P2-3: getOrCompute 锁获取失败不残留 inFlight，同 digest 后续调用可重试', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-infer-cas-lock-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cas = createInferCas({ cacheDir: dir });
  const key = { kind: 'paint', prompt: 'retry-after-lock-failure' };

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => cas.getOrCompute(key, async () => ({ v: 'must-not-run' }), { signal: ac.signal }),
    (err) => err?.name === 'AbortError' || err?.code === 'ABORTED',
  );
  // 未带 signal 的后续调用必须真正重算，而不是永远复现上一次的锁失败。
  const retry = await cas.getOrCompute(key, async () => ({ v: 'fresh' }));
  assert.equal(retry.cached, false);
  assert.deepEqual(retry.payload, { v: 'fresh' });
  const hit = await cas.getOrCompute(key, async () => ({ v: 'must-not-run' }));
  assert.equal(hit.cached, true);
  assert.deepEqual(hit.payload, { v: 'fresh' });
});
