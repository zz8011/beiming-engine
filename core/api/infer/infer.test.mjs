// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInferCas } from './cas.mjs';
import { createInferGateway, isLoopbackEndpoint } from './gateway.mjs';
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
    { spendApproval: { signedBy: 'human', quote: 'approve cloud review', reviewer: 'director', maxCostUsd: 0.5 } },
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
