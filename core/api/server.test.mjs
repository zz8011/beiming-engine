// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createV4HttpServer, rebaseDisjointOps } from './server.mjs';
import { estimateTokens } from './errors-helper.mjs';

async function startServer(opts = {}) {
  const server = createV4HttpServer(opts);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function reqJson(baseUrl, method, urlPath, body, headers = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}

test('v4 HTTP server serves 8 orthogonal verbs, 20x /probe zero rev bump, and single atomic Commit rev+1', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-srv-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));

  const { baseUrl, close } = await startServer({ dataDir, authToken: 'tok_secret_123' });
  t.after(close);
  const auth = { authorization: 'Bearer tok_secret_123' };

  // 1. capabilities ?view=router (< 1,500 tok)
  const capRes = await reqJson(baseUrl, 'GET', '/v1/capabilities?view=router', undefined, auth);
  assert.equal(capRes.status, 200);
  assert.equal(capRes.body.view, 'router');
  assert.ok(estimateTokens(capRes.body) < 1500);

  // 2. index search + get
  const searchRes = await reqJson(baseUrl, 'POST', '/v1/index/search', { q: 'ink', limit: 3 }, auth);
  assert.equal(searchRes.status, 200);
  assert.ok(searchRes.body.totalMatches >= 1);
  const firstId = searchRes.body.items[0].id;
  const getRes = await reqJson(baseUrl, 'GET', `/v1/index/item/${encodeURIComponent(firstId)}?sections=params`, undefined, auth);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.id, firstId);

  // 3. compile open (rev = 1)
  const openRes = await reqJson(baseUrl, 'POST', '/v1/films', {
    id: 'film_demo',
    spec: {
      irVersion: '1.0',
      seed: 1,
      output: { size: [1920, 1080], fps: '24/1', frames: 48 },
      shots: [
        { id: 's1', in: 0, out: 24, backend: 'beiming-webgpu', module: 's1.mjs', colorRef: 'srgb', cards: [] },
        { id: 's2', in: 24, out: 48, backend: 'beiming-webgpu', module: 's2.mjs', colorRef: 'srgb', cards: [] },
      ],
    },
  }, auth);
  assert.equal(openRes.status, 201);
  assert.equal(openRes.body.rev, 1);

  const filmFileBefore = await fs.readFile(path.join(dataDir, 'films', 'film_demo', 'film.json'), 'utf8');

  // 4. 连续 20 次 /probe：rev 增量严格为 0，且零磁盘写入
  for (let i = 0; i < 20; i++) {
    const pRes = await reqJson(baseUrl, 'POST', '/v1/films/film_demo/probe', {
      shotId: 's1',
      frame: i,
      baseRev: 1,
      ops: [{ op: 'set', path: 'shots/s1/module', value: `probe_${i}.mjs` }],
    }, auth);
    assert.equal(pRes.status, 200);
    assert.equal(pRes.body.rev, 1);
    assert.equal(pRes.body.meta.diskWrites, 0);
  }
  assert.equal(await fs.readFile(path.join(dataDir, 'films', 'film_demo', 'film.json'), 'utf8'), filmFileBefore);

  // 5. 单次原子 Commit -> rev 1 -> 2
  const commitRes = await reqJson(baseUrl, 'PUT', '/v1/films/film_demo/film', {
    baseRev: 1,
    shotId: 's1',
    ops: [{ op: 'set', path: 'shots/s1/module', value: 's1_final.mjs' }],
  }, auth);
  assert.equal(commitRes.status, 200);
  assert.equal(commitRes.body.rev, 2);

  // 6. run + job get/cancel + inspect + diff
  const runRes = await reqJson(baseUrl, 'POST', '/v1/films/film_demo/run', { action: 'render', tier: 'draft' }, auth);
  assert.equal(runRes.status, 200);
  assert.equal(runRes.body.status, 'succeeded');
  const jobRes = await reqJson(baseUrl, 'GET', `/v1/jobs/${runRes.body.jobId}`, undefined, auth);
  assert.equal(jobRes.status, 200);
  assert.equal(jobRes.body.job.id, runRes.body.jobId);

  // 禁止通过 /run 触发 paint-approve -> 403 AUTH_SPEND_APPROVAL_REQUIRED
  const badRun = await reqJson(baseUrl, 'POST', '/v1/films/film_demo/run', { action: 'paint-approve' }, auth);
  assert.equal(badRun.status, 403);
  assert.equal(badRun.body.error.code, 'AUTH_SPEND_APPROVAL_REQUIRED');

  const ledgerRes = await reqJson(baseUrl, 'GET', '/v1/films/film_demo/ledger', undefined, auth);
  assert.equal(ledgerRes.status, 200);
  assert.equal(ledgerRes.body.ledger.probes, 20);
  assert.equal(ledgerRes.body.ledger.commits, 1);
});

test('v4 HTTP server enforces disjoint shots/<id>/* rebase, 409 CONFLICT_REV, and PatchGuard refusal with zero rev bump', async (t) => {
  // 纯函数变基单元测试
  const okRebase = rebaseDisjointOps({
    baseRev: 1, latestRev: 2, shotId: 's2',
    ops: [{ op: 'set', path: 'shots/s2/module', value: 'b.mjs' }],
    history: [{ rev: 2, ops: [{ op: 'set', path: 'shots/s1/module', value: 'a.mjs' }] }],
  });
  assert.equal(okRebase.ok, true);
  assert.equal(okRebase.rebased, true);

  const cards = {
    'post.ink-outline@1': { livesIn: ['backend:beiming-webgpu'], params: { inkWeight: { min: 0.1, max: 4 } } },
  };
  const { baseUrl, close } = await startServer({ backends: ['beiming-webgpu', 'beiming-pt'], cards, envelopeTokenLimit: 400 });
  t.after(close);

  await reqJson(baseUrl, 'POST', '/v1/films', {
    id: 'f_rb',
    spec: {
      irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 48 },
      shots: [
        { id: 's1', in: 0, out: 24, backend: 'beiming-webgpu', module: 's1.mjs', colorRef: 'srgb', cards: [] },
        { id: 's2', in: 24, out: 48, backend: 'beiming-pt', module: 's2.mjs', colorRef: 'srgb', cards: [] },
      ],
    },
  });

  // 客户端 A 提交 s1 (rev 1 -> 2)
  const c1 = await reqJson(baseUrl, 'PUT', '/v1/films/f_rb/film', {
    baseRev: 1, shotId: 's1', ops: [{ op: 'set', path: 'shots/s1/module', value: 's1_a.mjs' }],
  });
  assert.equal(c1.status, 200);
  assert.equal(c1.body.rev, 2);

  // 客户端 B 以旧 baseRev=1 提交不相交的 s2 -> 自动无损变基成功 (rev 2 -> 3)
  const c2 = await reqJson(baseUrl, 'PUT', '/v1/films/f_rb/film', {
    baseRev: 1, shotId: 's2', ops: [{ op: 'set', path: 'shots/s2/module', value: 's2_b.mjs' }],
  });
  assert.equal(c2.status, 200);
  assert.equal(c2.body.rev, 3);
  assert.equal(c2.body.rebased, true);

  // 客户端 C 以旧 baseRev=1 提交重叠的 s1 -> 409 CONFLICT_REV
  const c3 = await reqJson(baseUrl, 'PUT', '/v1/films/f_rb/film', {
    baseRev: 1, shotId: 's1', ops: [{ op: 'set', path: 'shots/s1/module', value: 's1_conflict.mjs' }],
  });
  assert.equal(c3.status, 409);
  assert.equal(c3.body.error.code, 'CONFLICT_REV');

  // PatchGuard 拒答：把光栅卡装入 beiming-pt -> 422 且 rev 仍为 3，且 400 tok 下保留 refusalKeep <= 160 tok
  const badPatch = await reqJson(baseUrl, 'PUT', '/v1/films/f_rb/film', {
    baseRev: 3, shotId: 's2',
    ops: [{ op: 'add', path: 'shots/s2/cards/-', value: { as: 'ink', use: 'post.ink-outline@1', params: { inkWeight: 1.0 } } }],
  });
  assert.equal(badPatch.status, 422);
  assert.equal(badPatch.body.error.code, 'CAPABILITY_UNSUPPORTED');
  assert.ok(badPatch.body.data.refusalKeep);
  assert.ok(estimateTokens(badPatch.body.data.refusalKeep) <= 160);
  const readAfter = await reqJson(baseUrl, 'GET', '/v1/films/f_rb');
  assert.equal(readAfter.body.rev, 3);
});

test('v4 HTTP server serves all 4 HTTP-Only endpoints and invokes all 5 zero-coupling extension hooks', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-hooks-'));
  const wbDir = path.join(dir, 'wb');
  const artDir = path.join(dir, 'arts');
  await fs.mkdir(wbDir, { recursive: true });
  await fs.mkdir(path.join(artDir, 'f_hk'), { recursive: true });
  await fs.writeFile(path.join(wbDir, 'index.html'), '<!doctype html><h1>workbench</h1>', 'utf8');
  await fs.writeFile(path.join(artDir, 'f_hk', 'preview.webp'), Buffer.from('RIFFdemo'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const hookCalls = { auth: 0, policy: 0, critic: 0, approval: 0, pullLease: 0 };
  const { baseUrl, close } = await startServer({
    dataDir: dir,
    workbenchDir: wbDir,
    artifactsDir: artDir,
    authHook: async (_req, _route) => { hookCalls.auth += 1; return { ok: true, actor: 'custom', principal: { id: 'custom', actor: 'custom' } }; },
    policyHook: async () => { hookCalls.policy += 1; return true; },
    criticHook: async (report) => { hookCalls.critic += 1; return { layer: 'L5', gate: 'critic', ok: true, shotCount: report.shotCount }; },
    approvalHook: async ({ aid }) => { hookCalls.approval += 1; return { hooked: aid }; },
    pullLeaseHandler: (_req, res) => { hookCalls.pullLease += 1; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"lease":"ok"}'); },
  });
  t.after(close);

  // 1. pullLeaseHandler 挂载 /pull-lease/v0.1/*
  const leaseRes = await reqJson(baseUrl, 'GET', '/pull-lease/v0.1/status');
  assert.equal(leaseRes.status, 200);
  assert.equal(leaseRes.body.lease, 'ok');
  assert.equal(hookCalls.pullLease, 1);

  // 2. /workbench/* 静态托管 + 目录穿越防护（raw HTTP 保留 %2e%2e 触发服务端沙箱 400）
  const wbRes = await fetch(`${baseUrl}/workbench/`);
  assert.equal(wbRes.status, 200);
  assert.match(await wbRes.text(), /workbench/);
  const travRes = await fetch(`${baseUrl}/workbench/%2e%2e/arts/f_hk/preview.webp`);
  assert.equal(travRes.status === 400 || travRes.status === 404, true);

  // 3. 开工作区 + inspect 触发 criticHook -> SSE qa.verdict
  await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_hk' });
  const obs = await reqJson(baseUrl, 'POST', '/v1/films/f_hk/observe', { kind: 'metrics' });
  assert.equal(obs.status, 200);
  assert.equal(obs.body.verdict.gate, 'critic');
  assert.equal(hookCalls.critic, 1);

  // 4. Human-Only /approvals/:aid 拒绝 agent、允许 human 并写 approvals/spend-*.json
  const agentAppr = await reqJson(baseUrl, 'POST', '/v1/films/f_hk/approvals/sp1', { quote: 'auto', reviewer: 'bot' }, { 'x-beiming-actor': 'agent' });
  assert.equal(agentAppr.status, 403);
  assert.equal(agentAppr.body.error.code, 'AUTH_SPEND_APPROVAL_REQUIRED');

  const humanAppr = await reqJson(baseUrl, 'POST', '/v1/films/f_hk/approvals/sp1', { quote: '导演批准 $0.20 云绘制', reviewer: 'director', maxCostUsd: 0.2 });
  assert.equal(humanAppr.status, 200);
  assert.equal(hookCalls.approval, 1);
  const savedAppr = JSON.parse(await fs.readFile(path.join(dir, 'films', 'f_hk', 'approvals', 'spend-sp1.json'), 'utf8'));
  assert.equal(savedAppr.signedBy, 'human');

  // 5. SSE /events + Last-Event-ID 断线续传 + events.ndjson 落盘
  const sseAll = await fetch(`${baseUrl}/v1/films/f_hk/events?once=true`);
  assert.equal(sseAll.status, 200);
  const allText = await sseAll.text();
  assert.match(allText, /event: qa\.verdict/);
  assert.match(allText, /event: approval\.resolved/);

  const sseResume = await fetch(`${baseUrl}/v1/films/f_hk/events?once=true`, { headers: { 'last-event-id': '2' } });
  const resumeText = await sseResume.text();
  assert.equal(resumeText.includes('id: 1\n'), false);
  assert.equal(resumeText.includes('id: 2\n'), false);
  assert.match(resumeText, /id: 3\n/);

  // 6. 二进制产物端点 /artifacts/:name + 穿越拦截
  const artOk = await fetch(`${baseUrl}/v1/films/f_hk/artifacts/preview.webp`);
  assert.equal(artOk.status, 200);
  assert.equal(await artOk.text(), 'RIFFdemo');
  const artBad = await fetch(`${baseUrl}/v1/films/f_hk/artifacts/..%2Fwb%2Findex.html`);
  assert.equal(artBad.status, 400);

  assert.ok(hookCalls.auth >= 5);
  assert.ok(hookCalls.policy >= 1);
});

test('S3-D02 regression: human approval via HTTP aligns with createV4HttpServer for both approve and reject', async (t) => {
  const { baseUrl, close } = await startServer({
    cards: { 'paint.cloud-hero@1': { costBand: 'paid-approval', params: {} } },
  });
  t.after(close);

  await reqJson(baseUrl, 'POST', '/v1/films', {
    id: 'e2e_wb',
    spec: {
      irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 },
      shots: [{ id: 's1', in: 0, out: 24, backend: 'beiming-webgpu', module: 's1.mjs', colorRef: 'srgb', cards: [] }],
    },
  });

  // 1. approve -> HTTP 200 且解锁付费云卡
  const appr = await reqJson(baseUrl, 'POST', '/v1/films/e2e_wb/approvals/a1', {
    decision: 'approve', kind: 'spend', signedBy: 'director-alice', reason: '批准 $0.25 云绘制', estCostUsd: 0.25,
  });
  assert.equal(appr.status, 200);
  assert.equal(appr.body.approval.status, 'approved');
  assert.equal(appr.body.approval.reviewer, 'director-alice');

  const cloudOk = await reqJson(baseUrl, 'PUT', '/v1/films/e2e_wb/film', {
    baseRev: 1,
    shotId: 's1',
    ops: [{ op: 'add', path: 'shots/s1/cards/-', value: { as: 'cloud', use: 'paint.cloud-hero@1', params: {} } }],
  });
  assert.equal(cloudOk.status, 200);
  assert.equal(cloudOk.body.rev, 2);

  // 2. reject -> HTTP 200、status='rejected'、撤销授权并阻断后续云提交
  const rej = await reqJson(baseUrl, 'POST', '/v1/films/e2e_wb/approvals/a2', {
    decision: 'reject', kind: 'spend', signedBy: 'director-alice', reason: '超预算拒绝', estCostUsd: 1.5,
  });
  assert.equal(rej.status, 200);
  assert.equal(rej.body.approval.status, 'rejected');

  const cloudBlocked = await reqJson(baseUrl, 'PUT', '/v1/films/e2e_wb/film', {
    baseRev: 2,
    shotId: 's1',
    ops: [{ op: 'set', path: 'shots/s1/paidCloud', value: true }],
  });
  assert.equal(cloudBlocked.status, 403);
  assert.equal(cloudBlocked.body.error.code, 'AUTH_SPEND_APPROVAL_REQUIRED');

  const sse = await (await fetch(`${baseUrl}/v1/films/e2e_wb/events?once=true`)).text();
  assert.match(sse, /"status":"approved"/);
  assert.match(sse, /"status":"rejected"/);
});

test('principal 从 auth 决策真实透传到 runPolicyHook 与 recordApproval', async (t) => {
  const captured = { policy: [], approval: null };
  const { baseUrl, close } = await startServer({
    authHook: async (_req, route) => ({ ok: true, principal: { id: 'dir-1', actor: 'human', role: 'director' }, route: route.name }),
    policyHook: async (ctx) => { captured.policy.push({ verb: ctx.verb, principal: ctx.principal }); return true; },
    approvalHook: async ({ aid, principal }) => { captured.approval = { aid, principal }; return { hooked: aid }; },
  });
  t.after(close);

  const spec = {
    irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 },
    shots: [{ id: 's01', in: 0, out: 24, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] }],
  };

  // compile.open -> runPolicyHook
  const open = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_p1', spec });
  assert.equal(open.status, 201);
  // commit -> runPolicyHook
  const commit = await reqJson(baseUrl, 'PUT', '/v1/films/f_p1/film', { baseRev: 1, ops: [{ op: 'set', path: 'shots/s01/module', value: 's01_final.mjs' }] });
  assert.equal(commit.status, 200);
  // run -> runPolicyHook
  const run = await reqJson(baseUrl, 'POST', '/v1/films/f_p1/run', { action: 'render' });
  assert.equal(run.status, 200);
  // approval -> recordApproval + approvalHook
  const appr = await reqJson(baseUrl, 'POST', '/v1/films/f_p1/approvals/sp1', { quote: '导演确认', reviewer: 'director-alice', decision: 'approve' });
  assert.equal(appr.status, 200);
  assert.equal(appr.body.approval.principal.id, 'dir-1');
  assert.equal(appr.body.approval.principal.role, 'director');

  assert.ok(captured.policy.length >= 3);
  for (const p of captured.policy) {
    assert.equal(p.principal.id, 'dir-1');
    assert.equal(p.principal.actor, 'human');
    assert.equal(p.principal.role, 'director');
  }
  assert.equal(captured.approval.aid, 'sp1');
  assert.equal(captured.approval.principal.id, 'dir-1');
  assert.equal(captured.approval.principal.role, 'director');
});

test('principal 缺失或伪造时 Fail-Closed', async (t) => {
  const missing = await startServer({
    authHook: async (_req, _route) => ({ ok: true }),
  });
  t.after(missing.close);
  const m = await reqJson(missing.baseUrl, 'GET', '/v1/capabilities');
  assert.equal(m.status, 401);
  assert.equal(m.body.error.code, 'AUTH_PRINCIPAL_MISSING');

  const forged = await startServer({
    authHook: async (_req, _route) => ({ ok: true, principal: { id: '' } }),
  });
  t.after(forged.close);
  const f1 = await reqJson(forged.baseUrl, 'GET', '/v1/capabilities');
  assert.equal(f1.status, 403);
  assert.equal(f1.body.error.code, 'AUTH_PRINCIPAL_INVALID');

  const forgedStr = await startServer({
    authHook: async (_req, _route) => ({ ok: true, principal: 'hacker' }),
  });
  t.after(forgedStr.close);
  const f2 = await reqJson(forgedStr.baseUrl, 'POST', '/v1/films', { id: 'f_fail' });
  assert.equal(f2.status, 403);
  assert.equal(f2.body.error.code, 'AUTH_PRINCIPAL_INVALID');
});

// ── P1 六项回归（先红后绿：修复前必红、修复后必绿）────────────────────────────

test('P1-1: authHook 显式 ok:false / allowed:false 必须在 principal 归一化前 Fail-Closed', async (t) => {
  const okFalse = await startServer({
    authHook: async (_req, _route) => ({ ok: false, principal: { id: 'u1', actor: 'human' } }),
  });
  t.after(okFalse.close);
  const r1 = await reqJson(okFalse.baseUrl, 'GET', '/v1/capabilities');
  assert.equal(r1.status, 403);
  assert.equal(r1.body.error.code, 'AUTH_SCOPE_DENIED');

  const allowedFalse = await startServer({
    authHook: async (_req, _route) => ({ allowed: false, principal: { id: 'u1' } }),
  });
  t.after(allowedFalse.close);
  const r2 = await reqJson(allowedFalse.baseUrl, 'GET', '/v1/capabilities');
  assert.equal(r2.status, 403);
  assert.equal(r2.body.error.code, 'AUTH_SCOPE_DENIED');
});

test('P1-2: HTTP commit 的 server 特权位绝不来自请求体 body._server', async (t) => {
  const { baseUrl, close } = await startServer();
  t.after(close);
  await reqJson(baseUrl, 'POST', '/v1/films', {
    id: 'f_srv',
    spec: {
      irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 },
      predicates: { base: { exam: 'baseline-v1' } },
      shots: [{ id: 's01', in: 0, out: 24, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] }],
    },
  });
  const r = await reqJson(baseUrl, 'PUT', '/v1/films/f_srv/film', {
    baseRev: 1, _server: true,
    ops: [{ op: 'set', path: 'predicates/base', value: { exam: 'evil-v2' } }],
  });
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'AUTH_SCOPE_DENIED');
  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_srv');
  assert.equal(read.body.rev, 1);
  assert.deepEqual(read.body.doc.predicates.base, { exam: 'baseline-v1' });
});

test('P1-3: agent principal 即便 body.signedBy="human" 也必须在审批闸门前 Fail-Closed', async (t) => {
  const { baseUrl, close } = await startServer({
    authHook: async (_req, _route) => ({ ok: true, principal: { id: 'agent-7', actor: 'agent' } }),
  });
  t.after(close);
  await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_agent' });
  const r = await reqJson(baseUrl, 'POST', '/v1/films/f_agent/approvals/a1', {
    decision: 'approve', kind: 'spend', signedBy: 'human', reason: '伪人类签名', estCostUsd: 0.5,
  });
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'AUTH_SPEND_APPROVAL_REQUIRED');
});

test('P1-4: 根级全量写（无 ops/shotId）在旧 baseRev 下 409 冲突，成功后记录根写 op 并阻断后续旧 rev 写', async (t) => {
  const { baseUrl, close } = await startServer();
  t.after(close);
  const shots = (module) => [{ id: 's01', in: 0, out: 24, backend: 'beiming-webgpu', module, colorRef: 'srgb', cards: [] }];
  await reqJson(baseUrl, 'POST', '/v1/films', {
    id: 'f_root',
    spec: { irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 }, shots: shots('orig.mjs') },
  });

  // 普通 shot 写 rev 1 -> 2
  const c1 = await reqJson(baseUrl, 'PUT', '/v1/films/f_root/film', {
    baseRev: 1, shotId: 's01', ops: [{ op: 'set', path: 'shots/s01/module', value: 'a.mjs' }],
  });
  assert.equal(c1.status, 200);
  assert.equal(c1.body.rev, 2);

  // 全量写带旧 baseRev=1 -> 409（不得静默覆盖）
  const stale = await reqJson(baseUrl, 'PUT', '/v1/films/f_root/film', {
    baseRev: 1,
    film: { irVersion: '1.0', id: 'f_root', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 }, shots: shots('stale.mjs') },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'CONFLICT_REV');

  // 全量写带当前 baseRev=2 -> 200 rev 3
  const fresh = await reqJson(baseUrl, 'PUT', '/v1/films/f_root/film', {
    baseRev: 2,
    film: { irVersion: '1.0', id: 'f_root', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 }, shots: shots('fresh.mjs') },
  });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.rev, 3);
  const readFresh = await reqJson(baseUrl, 'GET', '/v1/films/f_root');
  assert.equal(readFresh.body.doc.shots[0].module, 'fresh.mjs');

  // 全量写历史记录根写 op：后续旧 baseRev=2 的 shot 写重叠 -> 409（证明根 op 已入 history）
  const after = await reqJson(baseUrl, 'PUT', '/v1/films/f_root/film', {
    baseRev: 2, shotId: 's01', ops: [{ op: 'set', path: 'shots/s01/module', value: 'x.mjs' }],
  });
  assert.equal(after.status, 409);
  assert.equal(after.body.error.code, 'CONFLICT_REV');
});

test('P1-5: POST /v1/films 重复 id（内存或 dataDir 均命中）在触碰任何状态前 409', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-dup-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { baseUrl, close } = await startServer({ dataDir });
  t.after(close);

  const open = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_dup' });
  assert.equal(open.status, 201);
  assert.equal(open.body.rev, 1);

  // 内存命中
  const dupMem = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_dup' });
  assert.equal(dupMem.status, 409);
  assert.equal(dupMem.body.error.code, 'CONFLICT_FILM_EXISTS');

  // dataDir 命中：预置另一个 id 的 film.json，但内存中并不存在
  const ghost = { irVersion: '1.0', id: 'f_ghost', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 }, shots: [] };
  await fs.mkdir(path.join(dataDir, 'films', 'f_ghost'), { recursive: true });
  await fs.writeFile(path.join(dataDir, 'films', 'f_ghost', 'film.json'), JSON.stringify({ rev: 7, doc: ghost }));
  const dupDisk = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_ghost' });
  assert.equal(dupDisk.status, 409);
  assert.equal(dupDisk.body.error.code, 'CONFLICT_FILM_EXISTS');

  // 重复打开不得重置原 rev
  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_dup');
  assert.equal(read.body.rev, 1);
});

test('P1-6: dataDir 落盘失败时先落盘后发布，失败后内存不得出现脏版本', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-persist-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { baseUrl, close } = await startServer({ dataDir });
  t.after(close);

  await reqJson(baseUrl, 'POST', '/v1/films', {
    id: 'f_persist',
    spec: { irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 }, shots: [{ id: 's01', in: 0, out: 24, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] }] },
  });

  // 把 film.json 换成非空目录 -> atomic rename 必然失败
  const filmJson = path.join(dataDir, 'films', 'f_persist', 'film.json');
  await fs.rm(filmJson, { force: true });
  await fs.mkdir(filmJson);
  await fs.writeFile(path.join(filmJson, 'block'), 'x');

  const commit = await reqJson(baseUrl, 'PUT', '/v1/films/f_persist/film', {
    baseRev: 1, ops: [{ op: 'set', path: 'shots/s01/module', value: 'dirty.mjs' }],
  });
  assert.equal(commit.status, 500);

  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_persist');
  assert.equal(read.body.rev, 1);
  assert.equal(read.body.doc.shots[0].module, 's01.mjs');
});

// ── 第二轮 P1 三项回归（先红后绿）─────────────────────────────────────────────

test('P1-7: per-film 串行事务 — 并发同 baseRev 提交不丢编辑、rev 严格递增', async (t) => {
  const { baseUrl, close } = await startServer();
  t.after(close);
  await reqJson(baseUrl, 'POST', '/v1/films', {
    id: 'f_tx',
    spec: {
      irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 48 },
      shots: [
        { id: 's01', in: 0, out: 24, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] },
        { id: 's02', in: 24, out: 48, backend: 'beiming-webgpu', module: 's02.mjs', colorRef: 'srgb', cards: [] },
      ],
    },
  });
  const [a, b] = await Promise.all([
    reqJson(baseUrl, 'PUT', '/v1/films/f_tx/film', { baseRev: 1, shotId: 's01', ops: [{ op: 'set', path: 'shots/s01/module', value: 'a.mjs' }] }),
    reqJson(baseUrl, 'PUT', '/v1/films/f_tx/film', { baseRev: 1, shotId: 's02', ops: [{ op: 'set', path: 'shots/s02/module', value: 'b.mjs' }] }),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual([a.body.rev, b.body.rev].sort((x, y) => x - y), [2, 3]);
  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_tx');
  assert.equal(read.body.rev, 3);
  assert.equal(read.body.doc.shots[0].module, 'a.mjs');
  assert.equal(read.body.doc.shots[1].module, 'b.mjs');
  const ledger = await reqJson(baseUrl, 'GET', '/v1/films/f_tx/ledger');
  assert.equal(ledger.body.ledger.commits, 2);
});

test('P1-8: dataDir 重启后按安全路径水合恢复既有 workspace，重复 open 仍 409', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-hydr-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const spec = { irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 }, shots: [{ id: 's01', in: 0, out: 24, backend: 'beiming-webgpu', module: 'v1.mjs', colorRef: 'srgb', cards: [] }] };

  const first = await startServer({ dataDir });
  await reqJson(first.baseUrl, 'POST', '/v1/films', { id: 'f_hyd', spec });
  const c1 = await reqJson(first.baseUrl, 'PUT', '/v1/films/f_hyd/film', { baseRev: 1, shotId: 's01', ops: [{ op: 'set', path: 'shots/s01/module', value: 'v2.mjs' }] });
  assert.equal(c1.status, 200);
  assert.equal(c1.body.rev, 2);
  await first.close();

  const second = await startServer({ dataDir });
  t.after(second.close);
  // 直接读 -> 从 film.json 水合（不再既 NOT_FOUND 又 CONFLICT_FILM_EXISTS 悬空）
  const read = await reqJson(second.baseUrl, 'GET', '/v1/films/f_hyd');
  assert.equal(read.status, 200);
  assert.equal(read.body.rev, 2);
  assert.equal(read.body.doc.shots[0].module, 'v2.mjs');
  // 水合后可提交
  const c2 = await reqJson(second.baseUrl, 'PUT', '/v1/films/f_hyd/film', { baseRev: 2, shotId: 's01', ops: [{ op: 'set', path: 'shots/s01/module', value: 'v3.mjs' }] });
  assert.equal(c2.status, 200);
  assert.equal(c2.body.rev, 3);
  // 已存在 id 仍 409
  const dup = await reqJson(second.baseUrl, 'POST', '/v1/films', { id: 'f_hyd' });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'CONFLICT_FILM_EXISTS');
  // 安全路径：目录穿越 id 一律 404，绝不逃出 dataDir
  assert.equal((await reqJson(second.baseUrl, 'GET', '/v1/films/%2e%2e')).status, 404);
  assert.equal((await reqJson(second.baseUrl, 'GET', '/v1/films/%2e%2e%2f%2e%2e%2fetc')).status, 404);
});

test('P1-9: 数字下标 patch 在变基重叠判定前规整为实体 ID，防绕过覆写', async (t) => {
  const { baseUrl, close } = await startServer();
  t.after(close);
  await reqJson(baseUrl, 'POST', '/v1/films', {
    id: 'f_idx',
    spec: {
      irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 48 },
      shots: [
        { id: 's01', in: 0, out: 24, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] },
        { id: 's02', in: 24, out: 48, backend: 'beiming-webgpu', module: 's02.mjs', colorRef: 'srgb', cards: [] },
      ],
    },
  });
  // 实体 ID 提交 s01 -> rev 2
  const c1 = await reqJson(baseUrl, 'PUT', '/v1/films/f_idx/film', { baseRev: 1, shotId: 's01', ops: [{ op: 'set', path: 'shots/s01/module', value: 's01_v2.mjs' }] });
  assert.equal(c1.body.rev, 2);
  // 过期数字下标 shots/0 指向已提交的 s01 -> 必须 409，不得覆写
  const stale = await reqJson(baseUrl, 'PUT', '/v1/films/f_idx/film', { baseRev: 1, ops: [{ op: 'set', path: 'shots/0/module', value: 'evil.mjs' }] });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'CONFLICT_REV');
  // 不相交的数字下标 shots/1（s02）仍可无损变基 -> rev 3
  const ok = await reqJson(baseUrl, 'PUT', '/v1/films/f_idx/film', { baseRev: 1, ops: [{ op: 'set', path: 'shots/1/module', value: 's02_v2.mjs' }] });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.rev, 3);
  assert.equal(ok.body.rebased, true);
  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_idx');
  assert.equal(read.body.doc.shots[0].module, 's01_v2.mjs');
  assert.equal(read.body.doc.shots[1].module, 's02_v2.mjs');
});
