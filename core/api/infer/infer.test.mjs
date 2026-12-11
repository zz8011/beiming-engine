// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInferCas } from './cas.mjs';
import { createInferGateway, isLoopbackEndpoint, signSpendApproval } from './gateway.mjs';
import { createV4ControlPlane } from '../server.mjs';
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
      { spendApproval: { kind: 'spend', decision: 'approve', signedBy: 'agent', quote: 'auto', reviewer: 'bot', maxCostUsd: 1 } },
    ),
    (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED' && /人类导演签署/.test(err.message),
  );

  // 额度不足拒绝
  await assert.rejects(
    () => gw.infer(
      { kind: 'review', provider: 'cloud-review', prompt: 'check shot 1' },
      { spendApproval: { kind: 'spend', decision: 'approve', signedBy: 'human', quote: 'limit 5c', reviewer: 'director', maxCostUsd: 0.05 } },
    ),
    (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED' && /超出已批准上限/.test(err.message),
  );

  // 人类签署且额度足够 -> 放行
  const ok = await gw.infer(
    { kind: 'review', provider: 'cloud-review', prompt: 'check shot 1' },
    { spendApproval: { kind: 'spend', signedBy: 'human', decision: 'approve', quote: 'approve cloud review', reviewer: 'director', maxCostUsd: 0.5 } },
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
    [{ kind: 'spend', quote: 'auto', reviewer: 'bot', decision: 'approve', maxCostUsd: 1 }, /人类导演签署/],
    [{ kind: 'spend', signedBy: 'bot', decision: 'approve', quote: 'auto', reviewer: 'bot', maxCostUsd: 1 }, /人类导演签署/],
    [{ kind: 'spend', signedBy: 'CI-RUNNER', decision: 'approve', quote: 'auto', reviewer: 'ci', maxCostUsd: 1 }, /人类导演签署/],
    [{ kind: 'spend', signedBy: 'human', actor: 'agent', decision: 'approve', quote: 'x', reviewer: 'director', maxCostUsd: 1 }, /人类导演签署/],
    [{ kind: 'spend', signedBy: 'Human', decision: 'approve', quote: 'x', reviewer: 'director', maxCostUsd: 1 }, /人类导演签署/],
    [{ kind: 'spend', signedBy: 'human', decision: 'approve', quote: 'no-cap', reviewer: 'director' }, /maxCostUsd/],
    [{ kind: 'spend', signedBy: 'human', decision: 'approve', quote: 'nan-cap', reviewer: 'director', maxCostUsd: Number.NaN }, /maxCostUsd/],
    [{ kind: 'spend', signedBy: 'human', decision: 'approve', quote: 'neg-cap', reviewer: 'director', maxCostUsd: -1 }, /maxCostUsd/],
    [{ kind: 'spend', signedBy: 'human', quote: 'missing-decision', reviewer: 'director', maxCostUsd: 1 }, /decision="approve"/],
    [{ kind: 'spend', signedBy: 'human', decision: 'reject', quote: 'denied', reviewer: 'director', maxCostUsd: 1 }, /decision="approve"/],
    [{ kind: 'spend', signedBy: 'human', decision: 'approve', status: 'rejected', quote: 'bad-status', reviewer: 'director', maxCostUsd: 1 }, /状态必须为 approved/],
  ];
  for (const [spendApproval, reasonRe] of forged) {
    await assert.rejects(
      () => gw.infer({ kind: 'review', provider: 'cloud-review', prompt: 'forged' }, { spendApproval }),
      (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED' && reasonRe.test(err.message),
      `必须拒绝非法审批并命中目标分支: ${JSON.stringify(spendApproval)}`,
    );
  }
  const ok = await gw.infer(
    { kind: 'review', provider: 'cloud-review', prompt: 'forged' },
    { spendApproval: { kind: 'spend', signedBy: 'human', actor: 'human', decision: 'approve', quote: 'ok', reviewer: 'director', maxCostUsd: 1 } },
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

test('PR136-P1-1: signatureMatches 遇多字节 64 字符签名返回 AUTH_SPEND_APPROVAL_REQUIRED 而不抛 RangeError', async () => {
  const secret = 'srv-test-hmac-key';
  const baseRec = {
    approvalId: 'apr_mb', filmId: 'film_mb', kind: 'spend', decision: 'approve', status: 'approved',
    signedBy: 'human', reviewer: 'director', quote: 'approved', maxCostUsd: 1.5,
  };
  let calls = 0;
  const gw = createInferGateway({
    providers: [{ id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08, invoke: async () => { calls += 1; return { score: 1 }; } }],
    approvalSecret: secret,
  });

  await assert.rejects(
    () => gw.infer(
      { kind: 'review', filmId: 'film_mb', provider: 'cloud-review', prompt: 'multibyte-sig' },
      { spendApproval: { ...baseRec, signature: '中'.repeat(64) } },
    ),
    (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED',
  );
  assert.equal(calls, 0);
});

test('PR136-P1-2: 非 spend 类型审批（publish/look）及符号链接 approvalsDir 一律 Fail-Closed 拒绝', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-infer-p1-2-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const realDir = path.join(base, 'approvals-real');
  await fs.mkdir(realDir, { recursive: true });
  const secret = 'srv-test-hmac-key';
  const isSpendRefusal = (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED';

  // 1) kind: 'publish' / 'look' 即使签名有效且落盘也必须拒收
  for (const kind of ['publish', 'look']) {
    const rec = {
      approvalId: `apr_${kind}`, filmId: 'film_k', kind, decision: 'approve', status: 'approved',
      signedBy: 'human', reviewer: 'director', quote: 'not-spend', maxCostUsd: 2,
    };
    const signed = { ...rec, signature: signSpendApproval(rec, secret) };
    await fs.writeFile(path.join(realDir, `spend-${rec.approvalId}.json`), JSON.stringify(rec), 'utf8');
    const gw = createInferGateway({
      providers: [{ id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08, invoke: async () => ({ score: 1 }) }],
      approvalSecret: secret,
      approvalsDir: realDir,
    });
    await assert.rejects(
      () => gw.infer({ kind: 'review', filmId: 'film_k', provider: 'cloud-review', prompt: `p-${kind}` }, { spendApproval: signed }),
      isSpendRefusal,
      `kind=${kind} 审批必须被拒绝`,
    );
  }

  // 2) 盘上记录 kind 非 spend 时即使请求声明 kind: 'spend' 也必须拒收
  const diskPublishRec = {
    approvalId: 'apr_disk_pub', filmId: 'film_k', kind: 'publish', decision: 'approve', status: 'approved',
    signedBy: 'human', reviewer: 'director', quote: 'disk-is-publish', maxCostUsd: 2,
  };
  await fs.writeFile(path.join(realDir, 'spend-apr_disk_pub.json'), JSON.stringify(diskPublishRec), 'utf8');
  const dirOnlyGw = createInferGateway({
    providers: [{ id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08, invoke: async () => ({ score: 1 }) }],
    approvalsDir: realDir,
  });
  await assert.rejects(
    () => dirOnlyGw.infer(
      { kind: 'review', filmId: 'film_k', provider: 'cloud-review', prompt: 'p-disk-pub' },
      { spendApproval: { ...diskPublishRec, kind: 'spend' } },
    ),
    isSpendRefusal,
    '盘上审批记录 kind 非 spend 必须被拒绝',
  );

  // 3) approvalsDir 为指向外部目录的符号链接时，即使内部审批文件合法也必须拒收
  const validRec = {
    approvalId: 'apr_sym', filmId: 'film_sym', kind: 'spend', decision: 'approve', status: 'approved',
    signedBy: 'human', reviewer: 'director', quote: 'approved', maxCostUsd: 2,
  };
  const validSigned = { ...validRec, signature: signSpendApproval(validRec, secret) };
  await fs.writeFile(path.join(realDir, 'spend-apr_sym.json'), JSON.stringify(validRec), 'utf8');
  const linkDir = path.join(base, 'approvals-link');
  await fs.symlink(realDir, linkDir);
  const symGw = createInferGateway({
    providers: [{ id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08, invoke: async () => ({ score: 1 }) }],
    approvalSecret: secret,
    approvalsDir: linkDir,
  });
  await assert.rejects(
    () => symGw.infer({ kind: 'review', filmId: 'film_sym', provider: 'cloud-review', prompt: 'p-sym' }, { spendApproval: validSigned }),
    isSpendRefusal,
    'approvalsDir 符号链接必须被拒绝',
  );
  // 真实目录对照放行
  const realGw = createInferGateway({
    providers: [{ id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08, invoke: async () => ({ score: 1 }) }],
    approvalSecret: secret,
    approvalsDir: realDir,
  });
  assert.equal((await realGw.infer({ kind: 'review', filmId: 'film_sym', provider: 'cloud-review', prompt: 'p-real' }, { spendApproval: validSigned })).ok, true);
});

test('PR136-P1-3: opts.filmId 与 request.filmId 冲突直接 Fail-Closed 拒收，单侧提供时锁定规范化唯一 filmId', async () => {
  const secret = 'srv-test-hmac-key';
  const recA = {
    approvalId: 'apr_a', filmId: 'film_A', kind: 'spend', decision: 'approve', status: 'approved',
    signedBy: 'human', reviewer: 'director', quote: 'only film_A', maxCostUsd: 2,
  };
  const signedA = { ...recA, signature: signSpendApproval(recA, secret) };
  const received = [];
  const gw = createInferGateway({
    providers: [{
      id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08,
      invoke: async (req) => { received.push(req); return { score: 0.95 }; },
    }],
    approvalSecret: secret,
  });

  // opts.filmId 与 request.filmId 分裂：拒收且 provider.invoke 零调用
  await assert.rejects(
    () => gw.infer(
      { kind: 'review', filmId: 'film_B_UNAUTHORIZED', provider: 'cloud-review', prompt: 'split-film' },
      { filmId: 'film_A', spendApproval: signedA },
    ),
    (err) => err instanceof CoreError && err.code === 'INVALID_ARGUMENT',
  );
  assert.equal(received.length, 0);

  // 单侧提供（仅 opts.filmId，含空白）：provider.invoke 收到规范化唯一 filmId
  const resOptOnly = await gw.infer(
    { kind: 'review', provider: 'cloud-review', prompt: 'opt-only' },
    { filmId: '  film_A  ', spendApproval: signedA },
  );
  assert.equal(resOptOnly.ok, true);
  assert.equal(received.at(-1).filmId, 'film_A');

  // 单侧提供（仅 request.filmId，含空白）：provider.invoke 收到规范化唯一 filmId
  const resReqOnly = await gw.infer(
    { kind: 'review', filmId: '  film_A  ', provider: 'cloud-review', prompt: 'req-only' },
    { spendApproval: signedA },
  );
  assert.equal(resReqOnly.ok, true);
  assert.equal(received.at(-1).filmId, 'film_A');
});

test('审批文件大小上限与非阻塞读取：超大审批文件与命名管道一律安全拒绝', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-infer-approval-bound-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const gw = createInferGateway({
    providers: [{ id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08, invoke: async () => { calls += 1; return { score: 1 }; } }],
    approvalsDir: dir,
  });

  const bigRec = {
    approvalId: 'apr_big', filmId: 'film_big', kind: 'spend', decision: 'approve', status: 'approved',
    signedBy: 'human', reviewer: 'director', quote: 'x'.repeat(70 * 1024), maxCostUsd: 2,
  };
  await fs.writeFile(path.join(dir, 'spend-apr_big.json'), JSON.stringify(bigRec), 'utf8');
  await assert.rejects(
    () => gw.infer({ kind: 'review', filmId: 'film_big', provider: 'cloud-review', prompt: 'oversize' }, { spendApproval: bigRec }),
    (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED' && /超过大小上限/.test(err.message),
  );

  if (process.platform !== 'win32') {
    const fifoPath = path.join(dir, 'spend-apr_fifo.json');
    const mk = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
    assert.equal(mk.status, 0, `mkfifo 失败: ${mk.stderr}`);
    const fifoRec = {
      approvalId: 'apr_fifo', filmId: 'film_fifo', kind: 'spend', decision: 'approve', status: 'approved',
      signedBy: 'human', reviewer: 'director', quote: 'fifo', maxCostUsd: 2,
    };
    await assert.rejects(
      () => gw.infer({ kind: 'review', filmId: 'film_fifo', provider: 'cloud-review', prompt: 'fifo' }, { spendApproval: fifoRec }),
      (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED',
    );
  }
  assert.equal(calls, 0);
});

test('CAS 按 resolvedFilmId 严格跨影片隔离，同影片规范化命中缓存', async () => {
  let calls = 0;
  const gw = createInferGateway({
    providers: [{
      id: 'local-paint', kinds: ['paint'], tier: 'local', costUsd: 0,
      invoke: async (req) => { calls += 1; return { film: req.filmId ?? 'unscoped', call: calls }; },
    }],
  });

  const a1 = await gw.infer({ kind: 'paint', filmId: 'film_alpha', prompt: 'same-prompt' });
  const a2 = await gw.infer({ kind: 'paint', prompt: 'same-prompt' }, { filmId: '  film_alpha  ' });
  const b1 = await gw.infer({ kind: 'paint', filmId: 'film_beta', prompt: 'same-prompt' });
  const u1 = await gw.infer({ kind: 'paint', prompt: 'same-prompt' });
  const u2 = await gw.infer({ kind: 'paint', prompt: 'same-prompt' });
  const lit = await gw.infer({ kind: 'paint', filmId: 'null', prompt: 'same-prompt' });

  assert.equal(a1.cached, false);
  assert.equal(a2.cached, true);
  assert.equal(a1.cacheKey, a2.cacheKey);
  assert.equal(b1.cached, false);
  assert.equal(b1.output.film, 'film_beta');
  assert.notEqual(b1.cacheKey, a1.cacheKey);
  assert.equal(u1.cached, false);
  assert.equal(u1.output.film, 'unscoped');
  assert.equal(u2.cached, true);
  assert.equal(u1.cacheKey, u2.cacheKey);
  assert.notEqual(u1.cacheKey, a1.cacheKey);
  assert.notEqual(u1.cacheKey, b1.cacheKey);
  assert.equal(lit.cached, false);
  assert.notEqual(lit.cacheKey, u1.cacheKey);
  assert.equal(calls, 4);
});

test('审批 64 KiB 读写契约与非阻塞有界读：精确边界、流式溢出、O_NONBLOCK 与 open 后 TOCTOU 全部闭环', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-infer-contract-64k-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'server-data');
  let hookCalls = 0;
  const plane = createV4ControlPlane({ dataDir, approvalHook: () => { hookCalls += 1; } });
  await plane.compileOpen({ id: 'film_cap' });
  const human = { id: 'dir-1', actor: 'human' };

  // 1) recordApproval 与 InferGateway 共享 64 KiB 上限：字面量字节期望（不取生产常量，常量被误改即红）。
  //    quote 含 4 字节 emoji 与 3 字节中文，字符数 < 字节数：精确 65,536 字节写入并放行，65,537 字节写前即拒且不触发 hook/落盘/事件
  const probeTemplate = {
    approvalId: 'apr_exact', filmId: 'film_cap', kind: 'spend', decision: 'approve', status: 'approved',
    quote: '', reviewer: 'director', source: 'workbench-human', maxCostUsd: 2, signedBy: 'human',
    signedAt: new Date(0).toISOString(), principal: human,
  };
  const quoteOfBytes = (bytes) => '😀'.repeat(Math.floor((bytes - 3) / 4)) + '中' + 'q'.repeat((bytes - 3) % 4);
  const overhead = Buffer.byteLength(`${JSON.stringify(probeTemplate, null, 2)}\n`, 'utf8');
  const exactQuote = quoteOfBytes(65536 - overhead);
  const overQuote = quoteOfBytes(65537 - overhead);
  assert.deepEqual(
    [exactQuote.length < 65536, Buffer.byteLength(exactQuote, 'utf8'), Buffer.byteLength(overQuote, 'utf8')],
    [true, 65536 - overhead, 65537 - overhead],
  );
  const okRes = await plane.recordApproval('film_cap', 'apr_exact', {
    kind: 'spend', decision: 'approve', reviewer: 'director', quote: exactQuote, maxCostUsd: 2,
  }, { principal: human });
  assert.equal(okRes.ok, true);
  assert.equal(hookCalls, 1);
  const approvalsDir = path.join(dataDir, 'films', 'film_cap', 'approvals');
  const exactFileStat = await fs.stat(path.join(approvalsDir, 'spend-apr_exact.json'));
  assert.equal(exactFileStat.size, 65536);

  let seenFlags = 0;
  let calls = 0;
  const gw = createInferGateway({
    providers: [{ id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08, invoke: async () => { calls += 1; return { score: 0.99 }; } }],
    approvalsDir,
    approvalFs: {
      lstat: fs.lstat,
      open: async (filePath, flags) => { seenFlags = flags; return fs.open(filePath, flags); },
    },
  });
  const okInfer = await gw.infer(
    { kind: 'review', filmId: 'film_cap', provider: 'cloud-review', prompt: 'exact-64k' },
    { spendApproval: okRes.approval },
  );
  assert.equal(okInfer.ok, true);
  assert.equal(calls, 1);
  if (fsConstants.O_NONBLOCK) assert.equal(Boolean(seenFlags & fsConstants.O_NONBLOCK), true);
  if (fsConstants.O_NOFOLLOW) assert.equal(Boolean(seenFlags & fsConstants.O_NOFOLLOW), true);

  await assert.rejects(
    () => plane.recordApproval('film_cap', 'apr_over1', {
      kind: 'spend', decision: 'approve', reviewer: 'director', quote: overQuote, maxCostUsd: 2,
    }, { principal: human }),
    (err) => err instanceof CoreError && err.code === 'INVALID_ARGUMENT' && err.httpStatus === 400,
  );
  assert.equal(hookCalls, 1, '超限拒写时不得触发 approvalHook');
  await assert.rejects(() => fs.access(path.join(approvalsDir, 'spend-apr_over1.json')), { code: 'ENOENT' });
  const resolvedEvents = plane.films.get('film_cap').events.filter((e) => e.type === 'approval.resolved');
  assert.equal(resolvedEvents.length, 1, '超限拒写时不得发射 approval.resolved 事件');

  // 2) 直接落盘 65,537 字节文件（quote 同样含多字节 UTF-8）被网关拒收
  const overRec = {
    approvalId: 'apr_disk_over', filmId: 'film_cap', kind: 'spend', decision: 'approve', status: 'approved',
    signedBy: 'human', reviewer: 'director', quote: '', maxCostUsd: 2,
  };
  overRec.quote = quoteOfBytes(65537 - Buffer.byteLength(JSON.stringify(overRec), 'utf8'));
  const overPayload = JSON.stringify(overRec);
  assert.equal(Buffer.byteLength(overPayload, 'utf8'), 65537);
  await fs.writeFile(path.join(approvalsDir, 'spend-apr_disk_over.json'), overPayload, 'utf8');
  await assert.rejects(
    () => gw.infer({ kind: 'review', filmId: 'film_cap', provider: 'cloud-review', prompt: 'disk-over' }, { spendApproval: overRec }),
    (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED' && /超过大小上限/.test(err.message),
  );

  // 3) readBoundedUtf8 流式溢出：fh.stat().size <= 64 KiB 但 read() 吐出 65,537 字节合法 JSON 仍须拒收并关闭句柄
  const growRec = {
    approvalId: 'apr_grow', filmId: 'film_cap', kind: 'spend', decision: 'approve', status: 'approved',
    signedBy: 'human', reviewer: 'director', quote: 'grow', maxCostUsd: 2,
  };
  const growBase = JSON.stringify(growRec);
  const growBuf = Buffer.from(`${growBase}${' '.repeat(65537 - Buffer.byteLength(growBase, 'utf8'))}`, 'utf8');
  assert.equal(growBuf.length, 65537);
  await fs.writeFile(path.join(approvalsDir, 'spend-apr_grow.json'), '{}', 'utf8');
  let growClosed = false;
  const growGw = createInferGateway({
    providers: [{ id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08, invoke: async () => { calls += 1; return { score: 1 }; } }],
    approvalsDir,
    approvalFs: {
      lstat: fs.lstat,
      open: async () => {
        let pos = 0;
        return {
          stat: async () => ({ isFile: () => true, size: 128 }),
          read: async (buf, offset, length) => {
            if (pos >= growBuf.length) return { bytesRead: 0, buffer: buf };
            const n = Math.min(16384, length, growBuf.length - pos);
            growBuf.copy(buf, offset, pos, pos + n);
            pos += n;
            return { bytesRead: n, buffer: buf };
          },
          close: async () => { growClosed = true; },
        };
      },
    },
  });
  await assert.rejects(
    () => growGw.infer({ kind: 'review', filmId: 'film_cap', provider: 'cloud-review', prompt: 'stream-over' }, { spendApproval: growRec }),
    (err) => err instanceof CoreError && err.code === 'AUTH_SPEND_APPROVAL_REQUIRED' && /超过大小上限/.test(err.message),
  );
  assert.equal(growClosed, true);

  // 4) open 后 TOCTOU：lstat 为普通文件，open 后 fh.stat().isFile() === false 须拒收并关闭句柄
  const approvalBytes = Buffer.from(growBase, 'utf8');
  let readCalls = 0;
  let toctouClosed = false;
  const toctouGw = createInferGateway({
    providers: [{ id: 'cloud-review', kinds: ['review'], tier: 'cloud', costUsd: 0.08, invoke: async () => { calls += 1; return { score: 1 }; } }],
    approvalsDir,
    approvalFs: {
      lstat: fs.lstat,
      open: async () => {
        let position = 0;
        return {
          stat: async () => ({ isFile: () => false, size: approvalBytes.length }),
          read: async (buffer, offset, length) => {
            readCalls += 1;
            const bytesRead = approvalBytes.copy(buffer, offset, position, position + length);
            position += bytesRead;
            return { bytesRead, buffer };
          },
          close: async () => { toctouClosed = true; },
        };
      },
    },
  });
  await assert.rejects(
    () => toctouGw.infer({ kind: 'review', filmId: 'film_cap', provider: 'cloud-review', prompt: 'toctou-nonfile' }, { spendApproval: growRec }),
    (err) => {
      assert.ok(err instanceof CoreError);
      assert.equal(err.code, 'AUTH_SPEND_APPROVAL_REQUIRED');
      assert.match(err.message, /未找到合法服务端审批文件/);
      return true;
    },
  );
  assert.equal(readCalls, 0);
  assert.equal(toctouClosed, true);
  assert.equal(calls, 1);
});
