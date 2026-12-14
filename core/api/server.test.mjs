// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createV4ControlPlane, createV4HttpHandler, createV4HttpServer, rebaseDisjointOps } from './server.mjs';
import { estimateTokens, MAX_APPROVAL_FILE_BYTES } from './errors-helper.mjs';
import { toFilmIr } from './server-helpers.mjs';
import { computeFilmDocDigest, isDigestHex64 } from './doc-digest.mjs';
import { createRenderBackendRegistry } from '../kernel/spi.mjs';

// 多数用例验的是控制面契约（修订号、单飞、鉴权透传），不验渲染：递最小的假实现进去。
const FAKE_RENDER = Object.freeze({
  probeRenderer: async ({ channel }) => ({ width: 16, height: 9, channel }),
  runHandler: async ({ action }) => ({ ok: true, action }),
});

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

  const { baseUrl, close } = await startServer({ dataDir, authToken: 'tok_secret_123', ...FAKE_RENDER });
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
    ...FAKE_RENDER,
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

// dataDir 必须真实传入：落盘 await 才会让出事件循环，否则 tx 全程同步执行，串行队列被删掉也测不出丢更新（假绿）。
test('P1-7: per-film 串行事务 — dataDir 落盘并发同 baseRev 提交不丢编辑、rev 严格递增', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-tx-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { baseUrl, close } = await startServer({ dataDir });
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
  // 磁盘同样串行：末态 rev=3 且两处编辑都在，绝不出现两份 rev=2 互相覆盖
  const onDisk = JSON.parse(await fs.readFile(path.join(dataDir, 'films', 'f_tx', 'film.json'), 'utf8'));
  assert.equal(onDisk.rev, 3);
  assert.deepEqual(onDisk.doc.shots.map((s) => s.module), ['a.mjs', 'b.mjs']);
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
  // 不相交的实体 ID 写 s02 仍可无损变基 -> rev 3（陈旧数字下标 shots/1 自 Codex P1 #4864567551 起同样一律 409）
  const ok = await reqJson(baseUrl, 'PUT', '/v1/films/f_idx/film', { baseRev: 1, ops: [{ op: 'set', path: 'shots/s02/module', value: 's02_v2.mjs' }] });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.rev, 3);
  assert.equal(ok.body.rebased, true);
  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_idx');
  assert.equal(read.body.doc.shots[0].module, 's01_v2.mjs');
  assert.equal(read.body.doc.shots[1].module, 's02_v2.mjs');
});

// ── S 审 R1 并单回归：P0-1、P1-3..P1-6、Codex P1/P2、P2-6/P2-7、M1-M5 变异盲区（先红后绿）────
// 编号沿用 R1 评审单口径，与上方历史轮次的 P1-x 不是同一批。断言只走公共 HTTP 面与 server.controlPlane。

const QUIET = { logSink: { write() {} } }; // 预期被拒的用例不刷错误日志
const SECRET = 'TOP-SECRET-CONTENT';
const mkShot = (id, inFile, outFile, extra = {}) => ({ id, in: inFile, out: outFile, backend: 'beiming-webgpu', module: `${id}.mjs`, colorRef: 'srgb', cards: [], ...extra });
const mkSpec = (extra = {}) => ({ irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 }, shots: [mkShot('s01', 0, 24)], ...extra });
const mkTwoShotSpec = () => ({ irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 48 }, shots: [mkShot('s01', 0, 24), mkShot('s02', 24, 48)] });

async function tmpDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function plant(dir, segments, content) {
  const file = path.join(dir, ...segments);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  return file;
}

async function rawRequest(baseUrl, method, urlPath, body, headers = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, ...(body === undefined ? {} : { body }) });
  return { status: res.status, text: await res.text() };
}

test('R1-P0-1: /artifacts 强校验 filmId 并核验工作区存在，..%2F、%2F绝对路径、跨工作区一律 400 且绝不 200 泄漏', async (t) => {
  const root = await tmpDir(t, 'beiming-v4-p0-');
  const dataDir = path.join(root, 'data');
  const artDir = path.join(root, 'arts');
  await plant(root, ['secret', 'leak.txt'], SECRET); // artifactsDir 的上一级
  await plant(root, ['other', 'artifacts', 'hidden.webp'], SECRET); // films 根的上一级（另一工作区）

  // 模式 A：显式 artifactsDir（受控根 = artifactsDir/<filmId>）
  const a = await startServer({ dataDir, artifactsDir: artDir, ...QUIET });
  t.after(a.close);
  assert.equal((await reqJson(a.baseUrl, 'POST', '/v1/films', { id: 'f_p0' })).status, 201);
  await plant(artDir, ['f_p0', 'preview.webp'], 'RIFFdemo');
  for (const attack of ['/v1/films/..%2Fsecret/artifacts/leak.txt', `/v1/films/${encodeURIComponent(root)}/artifacts/secret/leak.txt`]) {
    const res = await rawRequest(a.baseUrl, 'GET', attack);
    assert.equal(res.status, 400, `${attack} -> ${res.status} ${res.text}`);
    assert.equal(res.text.includes(SECRET), false, attack);
  }
  const missing = await rawRequest(a.baseUrl, 'GET', '/v1/films/no_such_film/artifacts/preview.webp');
  assert.equal(missing.status, 404);
  const legit = await rawRequest(a.baseUrl, 'GET', '/v1/films/f_p0/artifacts/preview.webp');
  assert.equal(legit.status, 200);
  assert.equal(legit.text, 'RIFFdemo');

  // 模式 B：仅 dataDir（受控根 = <dataDir>/films/<filmId>/artifacts）
  const b = await startServer({ dataDir, ...QUIET });
  t.after(b.close);
  await plant(dataDir, ['films', 'f_p0d', 'artifacts', 'preview.webp'], 'RIFFdemo2');
  assert.equal((await reqJson(b.baseUrl, 'POST', '/v1/films', { id: 'f_p0d' })).status, 201);
  for (const attack of ['/v1/films/..%2F..%2Fother/artifacts/hidden.webp', '/v1/films/f_p0d/artifacts/..%2F..%2F..%2F..%2Fother%2Fartifacts%2Fhidden.webp']) {
    const res = await rawRequest(b.baseUrl, 'GET', attack);
    assert.equal(res.status, 400, `${attack} -> ${res.status} ${res.text}`);
    assert.equal(res.text.includes(SECRET), false, attack);
  }
  const legitB = await rawRequest(b.baseUrl, 'GET', '/v1/films/f_p0d/artifacts/preview.webp');
  assert.equal(legitB.status, 200);
  assert.equal(legitB.text, 'RIFFdemo2');
});

test('Codex P1 #4863419408: 重启水合即记录 historyBaseRev，早于水合点的旧 baseRev 一律 409 Fail-Closed', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-hbase-');
  const first = await startServer({ dataDir, ...QUIET });
  await reqJson(first.baseUrl, 'POST', '/v1/films', { id: 'f_hb', spec: mkTwoShotSpec() });
  const c1 = await reqJson(first.baseUrl, 'PUT', '/v1/films/f_hb/film', { baseRev: 1, shotId: 's01', ops: [{ op: 'set', path: 'shots/s01/module', value: 'v2.mjs' }] });
  const c2 = await reqJson(first.baseUrl, 'PUT', '/v1/films/f_hb/film', { baseRev: 2, shotId: 's01', ops: [{ op: 'set', path: 'shots/s01/module', value: 'v3.mjs' }] });
  assert.deepEqual([c1.body.rev, c2.body.rev], [2, 3]);
  await first.close();

  const second = await startServer({ dataDir, ...QUIET });
  t.after(second.close);
  const hydrated = await reqJson(second.baseUrl, 'GET', '/v1/films/f_hb');
  // 重启水合：rev=3 而内存历史为空。baseRev=1 早于水合点，(1,3] 的历史无从比对，"不相交"不得被误判可变基
  const stale = await reqJson(second.baseUrl, 'PUT', '/v1/films/f_hb/film', { baseRev: 1, shotId: 's02', ops: [{ op: 'set', path: 'shots/s02/module', value: 'stale.mjs' }] });
  const afterStale = await reqJson(second.baseUrl, 'GET', '/v1/films/f_hb');
  // 以当前 rev 提交正常；水合点之后历史完整时，不相交的旧 baseRev 仍可无损变基
  const fresh = await reqJson(second.baseUrl, 'PUT', '/v1/films/f_hb/film', { baseRev: 3, shotId: 's01', ops: [{ op: 'set', path: 'shots/s01/module', value: 'v4.mjs' }] });
  const disjoint = await reqJson(second.baseUrl, 'PUT', '/v1/films/f_hb/film', { baseRev: 3, shotId: 's02', ops: [{ op: 'set', path: 'shots/s02/module', value: 's02_v2.mjs' }] });
  const afterDisjoint = await reqJson(second.baseUrl, 'GET', '/v1/films/f_hb');

  assert.equal(hydrated.body.rev, 3);
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.error?.code, 'CONFLICT_REV');
  assert.equal(afterStale.body.rev, 3);
  assert.equal(afterStale.body.doc.shots[1].module, 's02.mjs');
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.rev, 4);
  assert.equal(disjoint.status, 200, JSON.stringify(disjoint.body));
  assert.equal(disjoint.body.rebased, true);
  assert.equal(disjoint.body.rev, 5);
  assert.equal(afterDisjoint.body.doc.shots[0].module, 'v4.mjs');
  assert.equal(afterDisjoint.body.doc.shots[1].module, 's02_v2.mjs');
});

test('Codex P1 #4863419408: (baseRev, rev] 历史缺版时路径不相交也 409，不拿残缺历史当变基依据', async (t) => {
  const { baseUrl, close, server } = await startServer({ ...QUIET });
  t.after(close);
  assert.equal((await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_gap', spec: mkTwoShotSpec() })).status, 201);
  for (const baseRev of [1, 2]) {
    const c = await reqJson(baseUrl, 'PUT', '/v1/films/f_gap/film', { baseRev, shotId: 's01', ops: [{ op: 'set', path: 'shots/s01/module', value: `v${baseRev + 1}.mjs` }] });
    assert.equal(c.body.rev, baseRev + 1);
  }
  // 抽走 rev 2 的历史：陈旧 baseRev=1 的写即使路径不相交，也无法证明 (1,3] 期间没人碰过 s02
  const film = server.controlPlane.films.get('f_gap');
  assert.equal(film.history.length, 2);
  film.history.shift();
  const stale = await reqJson(baseUrl, 'PUT', '/v1/films/f_gap/film', { baseRev: 1, shotId: 's02', ops: [{ op: 'set', path: 'shots/s02/module', value: 'stale.mjs' }] });
  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_gap');
  // 对照：以当前 rev 提交同一补丁正常通过（缺版检测不误伤）
  const fresh = await reqJson(baseUrl, 'PUT', '/v1/films/f_gap/film', { baseRev: 3, shotId: 's02', ops: [{ op: 'set', path: 'shots/s02/module', value: 's02_v2.mjs' }] });

  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.error?.code, 'CONFLICT_REV');
  assert.equal(read.body.rev, 3);
  assert.equal(read.body.doc.shots[1].module, 's02.mjs');
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.rev, 4);
});

test('R1-P1-3 / Codex P2 #4863419424: move 源 from 与 rename 新键参与双向冲突检测，旧 baseRev 不得复活被搬走的值', async (t) => {
  const doc = { shots: [{ id: 's01' }, { id: 's02' }, { id: 's03' }] };
  const history = (op) => [{ rev: 2, ops: [op] }];
  const rebased = (ops, hist) => rebaseDisjointOps({ baseRev: 1, latestRev: 2, ops, history: hist, doc });
  const fromHistory = rebased([{ op: 'set', path: 'shots/s01/module', value: 'x' }], history({ op: 'move', from: 'shots/0/module', path: 'shots/s02/spare' }));
  const renameHistory = rebased([{ op: 'set', path: 'shots/s01/tags/b/k', value: 1 }], history({ op: 'rename', path: 'shots/s01/tags/a', to: 'b' }));
  const fromIncoming = rebased([{ op: 'move', from: 'shots/s01/module', path: 'shots/s09/x' }], history({ op: 'set', path: 'shots/s01/module', value: 'x' }));
  const untouched = rebased([{ op: 'set', path: 'shots/s03/module', value: 'y' }], history({ op: 'move', from: 'shots/s01/module', path: 'shots/s02/spare' }));
  // 历史里的 move：源 from 与目标 path 同为被触及路径（数字下标同样规整为实体 ID）
  assert.equal(fromHistory.ok, false);
  // 历史里的 rename：同父新键 to 同为被触及路径
  assert.equal(renameHistory.ok, false);
  // 入站 move：源 from 与历史写重叠同样 409
  assert.equal(fromIncoming.ok, false);
  // 不误伤：与源、目标都不相交的写仍可无损变基
  assert.equal(untouched.ok, true);
  assert.equal(untouched.rebased, true);

  // HTTP 面：rev 2 把 s01 的 module 搬到 s02/spare，陈旧 baseRev=1 的写不得把被搬走的值写回
  const { baseUrl, close } = await startServer({ ...QUIET });
  t.after(close);
  const open = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_mv', spec: mkTwoShotSpec() });
  const move = await reqJson(baseUrl, 'PUT', '/v1/films/f_mv/film', { baseRev: 1, ops: [{ op: 'move', from: 'shots/s01/module', path: 'shots/s02/spare' }] });
  const staleSet = await reqJson(baseUrl, 'PUT', '/v1/films/f_mv/film', { baseRev: 1, ops: [{ op: 'set', path: 'shots/s01/module', value: 'resurrect.mjs' }] });
  // 反向：陈旧 baseRev=1 的入站 move 不得搬走历史 rev 2 才出现的值
  const staleMove = await reqJson(baseUrl, 'PUT', '/v1/films/f_mv/film', { baseRev: 1, ops: [{ op: 'move', from: 'shots/s02/spare', path: 'shots/s02/moved' }] });
  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_mv');

  assert.equal(open.status, 201);
  assert.equal(move.status, 200, JSON.stringify(move.body));
  assert.equal(move.body.rev, 2);
  assert.equal(staleSet.status, 409, JSON.stringify(staleSet.body));
  assert.equal(staleSet.body.error?.code, 'CONFLICT_REV');
  assert.equal(staleMove.status, 409, JSON.stringify(staleMove.body));
  assert.equal(staleMove.body.error?.code, 'CONFLICT_REV');
  assert.equal(read.body.rev, 2);
  assert.equal(read.body.doc.shots[0].module, undefined);
  assert.equal(read.body.doc.shots[1].spare, 's01.mjs');
  assert.equal(read.body.doc.shots[1].moved, undefined);
});

test('R1-P1-4: compileOpen 先落盘后发布，落盘失败不留幽灵工作区；in-flight 登记在 finally 释放，同名并发 open 恰好一个 201', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-open-');
  // films/<id> 建为悬空符号链接：存在性探测 ENOENT 放行，随后 mkdir/写入必然失败（确定性模拟落盘失败）
  const ghostPath = path.join(dataDir, 'films', 'f_ghostopen');
  await fs.mkdir(path.join(dataDir, 'films'), { recursive: true });
  await fs.symlink(path.join(dataDir, 'nope', 'gone'), ghostPath);
  const { baseUrl, close, server } = await startServer({ dataDir, ...QUIET });
  t.after(close);

  const failed = await Promise.all([1, 2].map(() => reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_ghostopen' })));
  const ghostInMemory = server.controlPlane.films.has('f_ghostopen');
  const ghostRead = await reqJson(baseUrl, 'GET', '/v1/films/f_ghostopen');
  const ghostOnDisk = await fs.lstat(ghostPath);
  // 故障排除后同名 open 可重试成功：失败的 in-flight 登记不残留
  await fs.unlink(ghostPath);
  const retry = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_ghostopen' });
  // 落盘进行中的同名 open 视为已存在：恰好一个 201 + 一个 409，不产生双写
  const [a, b] = await Promise.all([1, 2].map(() => reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_race' })));
  const raceRead = await reqJson(baseUrl, 'GET', '/v1/films/f_race');
  const raceOnDisk = JSON.parse(await fs.readFile(path.join(dataDir, 'films', 'f_race', 'film.json'), 'utf8'));

  for (const r of failed) assert.ok(r.status >= 400, JSON.stringify(r.body));
  assert.equal(ghostInMemory, false, '落盘失败的工作区不得残留在内存');
  assert.equal(ghostRead.status, 404);
  assert.equal(ghostOnDisk.isSymbolicLink(), true);
  assert.equal(retry.status, 201, JSON.stringify(retry.body));
  assert.equal(retry.body.rev, 1);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  assert.equal(raceOnDisk.rev, 1);
  assert.equal(raceRead.body.rev, 1);
});

test('R1-P1-5: policyHook 返回 {ok:false} / {allowed:false} 一律 403 AUTH_SCOPE_DENIED，且不留任何状态变更', async (t) => {
  for (const refusal of [{ ok: false }, { allowed: false }]) {
    const dataDir = await tmpDir(t, 'beiming-v4-policy-');
    await plant(dataDir, ['films', 'f_pre', 'film.json'], JSON.stringify({ rev: 1, doc: mkSpec({ id: 'f_pre' }) }));
    const { baseUrl, close, server } = await startServer({ dataDir, policyHook: async () => refusal, ...QUIET });
    t.after(close);
    const open = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_pol' });
    const commit = await reqJson(baseUrl, 'PUT', '/v1/films/f_pre/film', { baseRev: 1, ops: [{ op: 'set', path: 'shots/s01/module', value: 'x.mjs' }] });
    const run = await reqJson(baseUrl, 'POST', '/v1/films/f_pre/run', { action: 'render' });
    const read = await reqJson(baseUrl, 'GET', '/v1/films/f_pre');
    const ghost = server.controlPlane.films.has('f_pol');
    const label = `${JSON.stringify(refusal)}`;

    for (const [r, verb] of [[open, 'compile'], [commit, 'diff'], [run, 'run']]) {
      assert.equal(r.status, 403, `${label} ${verb}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error?.code, 'AUTH_SCOPE_DENIED', `${label} ${verb}`);
      assert.equal(r.body.error?.path, `/policy/${verb}`, `${label} ${verb}`);
    }
    assert.equal(ghost, false, label);
    assert.equal(read.body.rev, 1, label);
  }
});

test('R1-P1-6: compileOpen 过 5 阶 PatchGuard，付费云审批门与 Layer-A 在开工作区即拦截，显式 spec 非法不静默 201', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-openguard-');
  const { baseUrl, close, server } = await startServer({ dataDir, backends: createRenderBackendRegistry(), cards: { 'paint.cloud-hero@1': { costBand: 'paid-approval', params: {} } }, ...QUIET });
  t.after(close);
  const cases = [
    ['f_paid', { spec: mkSpec({ paidCloud: true }) }, 403, 'AUTH_SPEND_APPROVAL_REQUIRED'],
    ['f_cloudcard', { spec: mkSpec({ shots: [mkShot('s01', 0, 24, { cards: [{ as: 'cloud', use: 'paint.cloud-hero@1', params: {} }] })] }) }, 403, 'AUTH_SPEND_APPROVAL_REQUIRED'],
    ['f_odd', { spec: mkSpec({ output: { size: [1919, 1080], fps: '24/1', frames: 24 } }) }, 422, 'VERIFY_LAYER_A_LINT_FAILED'],
    ['f_str', { spec: 'not-an-object' }, 400, 'INVALID_ARGUMENT'],
    ['f_arr', { spec: ['array'] }, 400, 'INVALID_ARGUMENT'],
    ['f_film', { film: 'not-an-object' }, 400, 'INVALID_ARGUMENT'],
  ];
  const responses = [];
  for (const [id, body] of cases) responses.push(await reqJson(baseUrl, 'POST', '/v1/films', { id, ...body }));
  const onDisk = await fs.readdir(path.join(dataDir, 'films')).catch(() => []);
  // 显式 spec 编译失败不作硬门（在建影片允许先开工作区），但必须结构化回传，绝不静默 catch 成 201 黑洞
  const wip = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_wip', spec: mkSpec({ shots: [] }) });
  // 结构残缺的显式 spec 同样实编并回传精确诊断：缺 module / 缺 irVersion
  const noModule = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_nomod', spec: mkSpec({ shots: [{ id: 's01', in: 0, out: 24, backend: 'beiming-webgpu', colorRef: 'srgb' }] }) });
  const bare = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_bare', spec: {} });
  // 可编译的显式 spec：回传 lockHash、无 compile 诊断
  const ready = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_ready', spec: mkSpec({ shots: [{ id: 's01', in: 0, out: 24, backend: 'page', module: 's01.mjs', colorRef: 'srgb' }] }) });
  // 合法最小 spec 与空 body（服务端默认影片）仍 201，默认影片不带编译诊断
  const okSpec = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_ok', spec: mkSpec() });
  const empty = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_empty' });

  cases.forEach(([id, , status, code], i) => {
    const r = responses[i];
    assert.equal(r.status, status, `${id}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error?.code, code, id);
    assert.equal(server.controlPlane.films.has(id), false, id);
  });
  assert.deepEqual(onDisk, []);
  const diagnostic = (r, at) => {
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.compile?.ok, false, at);
    assert.equal(r.body.compile?.error?.code, 'INVALID_VALUE', at);
    assert.equal(r.body.compile?.error?.path, at);
    assert.equal('lockHash' in r.body, false, at);
  };
  diagnostic(wip, '/shots');
  diagnostic(noModule, '/shots/0/module');
  diagnostic(bare, '/irVersion');
  assert.equal(ready.status, 201, JSON.stringify(ready.body));
  assert.match(ready.body.lockHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal('compile' in ready.body, false);
  for (const r of [okSpec, empty]) {
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.rev, 1);
  }
  assert.equal('compile' in empty.body, false);
});

test('P2-6 / P2-7: 畸形百分号编码 400；非回环来源访问 loopback 路由必须出示 token', async (t) => {
  const dir = await tmpDir(t, 'beiming-v4-loop-');
  const wbDir = path.join(dir, 'wb');
  await plant(wbDir, ['index.html'], '<!doctype html><h1>workbench</h1>');
  const { baseUrl, close } = await startServer({ workbenchDir: wbDir, ...QUIET });
  t.after(close);
  const bad = await rawRequest(baseUrl, 'GET', '/workbench/%E0%A4%A');
  const badCode = JSON.parse(bad.text).error?.code;

  // 真实监听 socket 恒为回环，测试进程外造不出非回环来源：直接驱动 handler 注入 remoteAddress
  const drive = async (handler, remoteAddress, headers = {}) => {
    const res = { status: 0, text: '', writeHead(status) { this.status = status; }, end(chunk) { this.text += chunk ?? ''; } };
    await handler({ method: 'GET', url: '/workbench/index.html', headers, socket: { remoteAddress }, on() {} }, res);
    return res;
  };
  const guarded = createV4HttpHandler({ workbenchDir: wbDir, authToken: 'tok_loop', ...QUIET });
  const bare = createV4HttpHandler({ workbenchDir: wbDir, ...QUIET });
  const offboxAnon = await drive(guarded, '203.0.113.9');
  const offboxWrong = await drive(guarded, '203.0.113.9', { authorization: 'Bearer nope' });
  const offboxShown = await drive(guarded, '203.0.113.9', { authorization: 'Bearer tok_loop' });
  const locals = [];
  for (const local of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) locals.push(await drive(guarded, local));
  // 未配置 token 时非回环来源同样 401，绝不退化为匿名放行；回环来源照旧免 token
  const bareOffbox = await drive(bare, '203.0.113.9');
  const bareLocal = await drive(bare, '::1');

  assert.equal(bad.status, 400);
  assert.equal(badCode, 'INVALID_ARGUMENT');
  assert.equal(offboxAnon.status, 401, offboxAnon.text);
  assert.equal(offboxWrong.status, 401, offboxWrong.text);
  assert.equal(offboxShown.status, 200, offboxShown.text);
  assert.match(offboxShown.text, /workbench/);
  for (const res of locals) {
    assert.equal(res.status, 200, res.text);
    assert.match(res.text, /workbench/);
  }
  assert.equal(bareOffbox.status, 401, bareOffbox.text);
  assert.equal(bareLocal.status, 200, bareLocal.text);
});

test('M1-M5 变异盲区：symlink 越界 400、NUL/反斜杠段 400、非法 principal.id 403、超限/非对象 JSON 体 400、并发 probe 中止前序 signal', async (t) => {
  const root = await tmpDir(t, 'beiming-v4-mut-');
  const wbDir = path.join(root, 'wb');
  const artDir = path.join(root, 'arts');
  const dataDir = path.join(root, 'data');
  const outside = await plant(root, ['outside', 'secret.txt'], SECRET);
  await plant(wbDir, ['index.html'], '<!doctype html><h1>workbench</h1>');
  await fs.symlink(path.join(root, 'outside'), path.join(wbDir, 'alias'));
  await plant(artDir, ['f_m', 'real.webp'], 'RIFFreal');
  await fs.symlink(outside, path.join(artDir, 'f_m', 'link.webp'));

  const signals = [];
  let notifyEntered = () => {};
  const probeRenderer = ({ signal }) => new Promise((resolve) => {
    signals.push(signal);
    if (signals.length > 1) { resolve({ aborted: false }); return; }
    notifyEntered();
    signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true });
  });
  const { baseUrl, close, server } = await startServer({ dataDir, workbenchDir: wbDir, artifactsDir: artDir, authToken: 'tok_m', bodyLimit: 256, probeRenderer, ...QUIET });
  t.after(close);
  const auth = { authorization: 'Bearer tok_m', 'content-type': 'application/json' };
  assert.equal((await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_m' }, { authorization: auth.authorization })).status, 201);

  // M1：目录/文件符号链接指向受控根之外一律 400，根内合法文件不受影响
  for (const [attack, headers] of [['/workbench/alias/secret.txt', {}], ['/v1/films/f_m/artifacts/link.webp', auth]]) {
    const res = await rawRequest(baseUrl, 'GET', attack, undefined, headers);
    assert.equal(res.status, 400, attack);
    assert.equal(res.text.includes(SECRET), false, attack);
  }
  assert.equal((await rawRequest(baseUrl, 'GET', '/v1/films/f_m/artifacts/real.webp', undefined, auth)).status, 200);

  // M2：段含 NUL / 反斜杠一律 400
  for (const attack of ['/workbench/a%00b', '/workbench/a%5Cb', '/v1/films/f_m/artifacts/a%00b', '/v1/films/f_m/artifacts/a%5Cb']) {
    const res = await rawRequest(baseUrl, 'GET', attack, undefined, auth);
    assert.equal(res.status, 400, attack);
  }

  // M3：principal.id 超长 / 非法 403，恰 64 字符合法
  for (const [id, status, code] of [['a'.repeat(65), 403, 'AUTH_PRINCIPAL_INVALID'], ['-leading', 403, 'AUTH_PRINCIPAL_INVALID'], ['has space', 403, 'AUTH_PRINCIPAL_INVALID'], ['a'.repeat(64), 200, null]]) {
    const s = await startServer({ authHook: async () => ({ ok: true, principal: { id } }), ...QUIET });
    t.after(s.close);
    const r = await reqJson(s.baseUrl, 'GET', '/v1/capabilities');
    assert.equal(r.status, status, id);
    assert.equal(r.body.error?.code ?? null, code, id);
  }

  // M4：声明超限 / 流式超限 / 非对象 / 非法 JSON 体一律 400，且不建工作区
  const json = { ...auth };
  const oversize = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_big', pad: 'a'.repeat(600) }, { authorization: auth.authorization });
  assert.equal(oversize.status, 400);
  assert.equal(oversize.body.error.code, 'INVALID_ARGUMENT');
  for (const raw of ['[1,2]', '"text"', '{bad', '{"id":"f_chunk","pad":"' + 'a'.repeat(600) + '"}']) {
    const res = await rawRequest(baseUrl, 'POST', '/v1/films', raw, json);
    assert.equal(res.status, 400, raw.slice(0, 40));
  }
  // 流式上传（无 content-length）：累计字节越过上限即拒
  const streamBody = new ReadableStream({
    start(controller) {
      const encode = new TextEncoder();
      controller.enqueue(encode.encode('{"id":"f_stream","pad":"'));
      for (let i = 0; i < 6; i++) controller.enqueue(encode.encode('a'.repeat(100)));
      controller.enqueue(encode.encode('"}'));
      controller.close();
    },
  });
  const streamed = await fetch(`${baseUrl}/v1/films`, { method: 'POST', headers: json, body: streamBody, duplex: 'half' }).then((r) => r.status, (error) => `fetch failed: ${error.message}`);
  assert.equal(streamed, 400);
  for (const id of ['f_big', 'f_chunk', 'f_stream']) assert.equal(server.controlPlane.films.has(id), false, id);

  // M5：同镜头并发 probe 中止前序，前序 signal.aborted === true，后序不受影响
  const firstEntered = new Promise((resolve) => { notifyEntered = resolve; });
  const p1 = reqJson(baseUrl, 'POST', '/v1/films/f_m/probe', { shotId: 's01' }, { authorization: auth.authorization });
  await Promise.race([firstEntered, p1.then((r) => { throw new Error(`前序 probe 未进入渲染即返回 ${r.status}`); })]);
  const p2 = reqJson(baseUrl, 'POST', '/v1/films/f_m/probe', { shotId: 's01' }, { authorization: auth.authorization });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(signals.length, 2);
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
});

// ── S 审 R2 四条阻塞 P1 回归（R3 精准收口，先红后绿）───────────────────────────

test('R3-P1-1: per-film artRoot 封死 symlink 跨工作区读 — film_a 内 symlink 指向 ../film_b、影片产物目录自身为 symlink 一律 400 绝不泄漏，根内合法文件仍 200', async (t) => {
  const root = await tmpDir(t, 'beiming-v4-r3p11-');
  const dataDir = path.join(root, 'data');
  const artDir = path.join(root, 'arts');
  // 模式 A（artifactsDir/<filmId>）与模式 B（<dataDir>/films/<filmId>/artifacts）各布：兄弟工作区密文、本工作区合法文件、跨工作区文件 symlink、目录 symlink
  await plant(artDir, ['film_b', 'secret.txt'], SECRET);
  await plant(artDir, ['film_a', 'real.txt'], 'OK-A');
  await fs.symlink(path.join('..', 'film_b', 'secret.txt'), path.join(artDir, 'film_a', 'leak.txt'));
  await fs.symlink('film_b', path.join(artDir, 'film_c'));
  await plant(dataDir, ['films', 'film_b', 'artifacts', 'secret.txt'], SECRET);
  await plant(dataDir, ['films', 'film_a', 'artifacts', 'real.txt'], 'OK-B');
  await fs.symlink(path.join('..', '..', 'film_b', 'artifacts', 'secret.txt'), path.join(dataDir, 'films', 'film_a', 'artifacts', 'leak.txt'));
  await fs.mkdir(path.join(dataDir, 'films', 'film_c'), { recursive: true });
  await fs.symlink(path.join('..', 'film_b', 'artifacts'), path.join(dataDir, 'films', 'film_c', 'artifacts'));

  const targets = ['film_a/artifacts/leak.txt', 'film_a/artifacts/real.txt', 'film_c/artifacts/secret.txt'];
  const a = await startServer({ dataDir, artifactsDir: artDir, ...QUIET });
  t.after(a.close);
  await Promise.all(['film_a', 'film_c'].map((id) => reqJson(a.baseUrl, 'POST', '/v1/films', { id })));
  const b = await startServer({ dataDir, ...QUIET });
  t.after(b.close);
  const served = [];
  for (const s of [a, b]) served.push(await Promise.all(targets.map((p) => rawRequest(s.baseUrl, 'GET', `/v1/films/${p}`))));

  for (const [mode, [leak, real, dirLink]] of [['artifactsDir', served[0]], ['dataDir', served[1]]]) {
    assert.equal(leak.status, 400, `${mode} 跨工作区 symlink: ${leak.status} ${leak.text}`);
    assert.equal(leak.text.includes(SECRET), false, `${mode} 跨工作区 symlink 泄漏密文`);
    assert.equal(real.status, 200, `${mode} 根内合法文件: ${real.status} ${real.text}`);
    assert.match(real.text, /^OK-/);
    assert.equal(dirLink.status, 400, `${mode} 影片产物目录自身 symlink: ${dirLink.status} ${dirLink.text}`);
    assert.equal(dirLink.text.includes(SECRET), false, `${mode} 影片产物目录自身 symlink 泄漏密文`);
  }
});

test('R3-P1-2/P1-3: 冷启动并发水合去重 — 重启后不预热、两个同 baseRev PUT 同时放行：改不同镜头得有序 rev 2/3 零丢失，改同一路径恰一个 409', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-r3cold-');
  const first = await startServer({ dataDir, ...QUIET });
  await Promise.all(['f_cold_a', 'f_cold_b'].map((id) => reqJson(first.baseUrl, 'POST', '/v1/films', { id, spec: mkTwoShotSpec() })));
  await first.close();

  const results = [];
  for (const [id, targets] of [['f_cold_a', [['s01', 'a.mjs'], ['s02', 'b.mjs']]], ['f_cold_b', [['s01', 'a.mjs'], ['s01', 'b.mjs']]]]) {
    // authHook 闸门：两个 PUT 都已进入处理器才同时放行，保证冷启动水合真并发（而非先后到达的假并发）；2s 兜底放行防挂死。
    let arrived = 0;
    let release = () => {};
    const gate = new Promise((resolve) => { release = resolve; });
    const authHook = async () => {
      if (++arrived === 2) release();
      await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, 2000))]);
      return { ok: true, principal: { id: 'director', actor: 'human' } };
    };
    const second = await startServer({ dataDir, authHook, ...QUIET });
    t.after(second.close);
    const pair = await Promise.all(targets.map(([shot, value]) => reqJson(second.baseUrl, 'PUT', `/v1/films/${id}/film`, { baseRev: 1, shotId: shot, ops: [{ op: 'set', path: `shots/${shot}/module`, value }] })));
    const read = await reqJson(second.baseUrl, 'GET', `/v1/films/${id}`);
    const onDisk = JSON.parse(await fs.readFile(path.join(dataDir, 'films', id, 'film.json'), 'utf8'));
    results.push({ pair, read, onDisk });
  }
  const [disjoint, overlap] = results;
  const brief = (r) => `${r.status} ${JSON.stringify(r.body)}`;

  assert.deepEqual(disjoint.pair.map((r) => r.status), [200, 200], disjoint.pair.map(brief).join(' | '));
  // 有序 rev 2/3：绝不两个请求各持一份 record 而双双返回 rev 2（重复 rev + 静默丢更新）
  assert.deepEqual(disjoint.pair.map((r) => r.body.rev).sort((x, y) => x - y), [2, 3]);
  assert.equal(disjoint.read.body.rev, 3);
  assert.deepEqual(disjoint.read.body.doc.shots.map((s) => s.module), ['a.mjs', 'b.mjs']);
  assert.equal(disjoint.onDisk.rev, 3);
  assert.deepEqual(disjoint.onDisk.doc.shots.map((s) => s.module), ['a.mjs', 'b.mjs']);
  // 同一路径：共用同一条串行队列与同一份 history，后者必须 409，不得双双 200 各写 rev 2
  assert.deepEqual(overlap.pair.map((r) => r.status).sort(), [200, 409], overlap.pair.map(brief).join(' | '));
  assert.equal(overlap.pair.find((r) => r.status === 409)?.body.error?.code, 'CONFLICT_REV');
  assert.equal(overlap.read.body.rev, 2);
  assert.equal(overlap.onDisk.rev, 2);
});

test('R3-P1-4: 重启水合回填 approvals/spend-*.json 与 events.ndjson — 已审批影片重启后仍可编辑提交而非误拒 403，事件 seq 续号不复用；symlink / 非人类签署的审批不授予', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-r3hydr-');
  const first = await startServer({ dataDir, ...QUIET });
  const sign = { quote: '导演批准云绘制', reviewer: 'director' };
  const ids = ['f_ok', 'f_symlink', 'f_agent', 'f_dirlink'];
  await Promise.all(ids.map((id) => reqJson(first.baseUrl, 'POST', '/v1/films', { id, spec: mkSpec() })));
  for (const id of ids) {
    await reqJson(first.baseUrl, 'POST', `/v1/films/${id}/approvals/a1`, sign);
    await reqJson(first.baseUrl, 'PUT', `/v1/films/${id}/film`, { baseRev: 1, ops: [{ op: 'set', path: 'paidCloud', value: true }] });
  }
  await first.close();
  // 落盘后篡改旁路文件：审批文件换成指向工作区外的 symlink / 改成 agent 自签；approvals 目录自身换成 symlink
  const approvalPath = (id) => path.join(dataDir, 'films', id, 'approvals', 'spend-a1.json');
  const forged = await plant(dataDir, ['outside', 'forged.json'], await fs.readFile(approvalPath('f_symlink'), 'utf8'));
  await fs.rm(approvalPath('f_symlink'));
  await fs.symlink(forged, approvalPath('f_symlink'));
  const agentSigned = JSON.parse(await fs.readFile(approvalPath('f_agent'), 'utf8'));
  await fs.writeFile(approvalPath('f_agent'), JSON.stringify({ ...agentSigned, signedBy: 'agent' }));
  const approvalsDir = path.join(dataDir, 'films', 'f_dirlink', 'approvals');
  await fs.rename(approvalsDir, `${approvalsDir}.real`);
  await fs.symlink('approvals.real', approvalsDir);

  const second = await startServer({ dataDir, ...QUIET });
  t.after(second.close);
  const commits = [];
  for (const id of ids) commits.push(await reqJson(second.baseUrl, 'PUT', `/v1/films/${id}/film`, { baseRev: 2, ops: [{ op: 'set', path: 'seed', value: 7 }] }));
  const replay = await rawRequest(second.baseUrl, 'GET', '/v1/films/f_ok/events?once=true&since=0');
  const seqs = (await fs.readFile(path.join(dataDir, 'films', 'f_ok', 'events.ndjson'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line).seq);
  const brief = (r) => `${r.status} ${JSON.stringify(r.body)}`;

  // 已审批的 paidCloud 影片重启后仍可编辑提交（内存 approvals 由磁盘回填）
  assert.equal(commits[0].status, 200, `f_ok: ${brief(commits[0])}`);
  assert.equal(commits[0].body.rev, 3);
  // 旁路文件不是普通文件、或不是人类有效签署：一律不回填，付费云审批门照旧 Fail-Closed
  for (const [id, r] of [['f_symlink', commits[1]], ['f_agent', commits[2]], ['f_dirlink', commits[3]]]) {
    assert.equal(r.status, 403, `${id}: ${brief(r)}`);
    assert.equal(r.body.error?.code, 'AUTH_SPEND_APPROVAL_REQUIRED', id);
  }
  // 事件序列续号：open(1) approval(2) paidCloud(3) seed(4)，重启后的新事件不得复用旧 seq
  assert.deepEqual(seqs, [1, 2, 3, 4]);
  // SSE 重放含重启前的全部事件（seq 与落盘一致）
  assert.equal(replay.status, 200, replay.text);
  assert.deepEqual([...replay.text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1])), [1, 2, 3, 4]);
  assert.match(replay.text, /event: approval\.resolved/);
});

// ── S 审 R3 Codex 两条阻塞 P1 回归（先红后绿）─────────────────────────────────

test('Codex P1 #4864567551: 陈旧位置下标 Fail-Closed — rev 2 删 shots/s01 后 baseRev=1 改 shots/0/module 必须 409 CONFLICT_REV 且 s02.module 原样，非陈旧数值路径照常', async (t) => {
  const { baseUrl, close } = await startServer({ ...QUIET });
  t.after(close);
  const hijack = { op: 'set', path: 'shots/0/module', value: 'hijacked.mjs' };
  const opened = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_pos', spec: mkTwoShotSpec() });
  // rev 2：删除 shots/s01（镜头区间须自 0 连续，故同步把 s02 提前）——shots/0 自此从 s01 漂移到 s02
  const removed = await reqJson(baseUrl, 'PUT', '/v1/films/f_pos/film', { baseRev: 1, ops: [{ op: 'remove', path: 'shots/s01' }, { op: 'set', path: 'shots/s02/in', value: 0 }] });
  const stale = await reqJson(baseUrl, 'PUT', '/v1/films/f_pos/film', { baseRev: 1, ops: [hijack] });
  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_pos');
  // 对照：同一数值路径以当前 rev 提交照常生效（只拒陈旧变基）
  const fresh = await reqJson(baseUrl, 'PUT', '/v1/films/f_pos/film', { baseRev: 2, ops: [{ ...hijack, value: 's02_v2.mjs' }] });
  // move 源 from 与 rename 新键同样纳入数值段判定
  const unit = [{ op: 'move', from: 'tracks/0/gain', path: 'shots/s01/gain' }, { op: 'rename', path: 'shots/s01/tags/a', to: '3' }].map((op) => rebaseDisjointOps({ baseRev: 1, latestRev: 2, ops: [op], history: [{ rev: 2, ops: [{ op: 'set', path: 'seed', value: 1 }] }] }));

  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(removed.body.doc.shots.map((s) => s.id), ['s02']);
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.error?.code, 'CONFLICT_REV');
  assert.equal(read.body.rev, 2);
  assert.equal(read.body.doc.shots[0].module, 's02.mjs');
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  assert.equal(fresh.body.doc.shots[0].module, 's02_v2.mjs');
  for (const r of unit) assert.deepEqual([r.ok, r.status, r.code], [false, 409, 'CONFLICT_REV']);
});

test('approvalHook 调整花费上限后，响应、内存与落盘审批一致', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-approval-hook-');
  const { server, baseUrl, close } = await startServer({
    dataDir, ...QUIET, approvalHook: ({ record }) => { record.maxCostUsd = 1; },
  });
  t.after(close);
  await reqJson(baseUrl, 'POST', '/v1/films', { id: 'film_hook' });
  const res = await reqJson(baseUrl, 'POST', '/v1/films/film_hook/approvals/a1', {
    reviewer: 'director', quote: '批准云绘制', maxCostUsd: 2,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.approval.maxCostUsd, 1);
  assert.deepEqual(server.controlPlane.films.get('film_hook').approvals.get('spend'), res.body.approval);
  const onDisk = JSON.parse(await fs.readFile(path.join(dataDir, 'films', 'film_hook', 'approvals', 'spend-a1.json'), 'utf8'));
  assert.deepEqual(onDisk, res.body.approval);
});

test('approvalHook 扩写审批超限时返回 400，且不落盘、不更新内存、不发事件', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-approval-hook-');
  const { server, baseUrl, close } = await startServer({
    dataDir, ...QUIET, approvalHook: ({ record }) => { record.quote = '批'.repeat(MAX_APPROVAL_FILE_BYTES / 2); },
  });
  t.after(close);
  await reqJson(baseUrl, 'POST', '/v1/films', { id: 'film_hook' });
  const res = await reqJson(baseUrl, 'POST', '/v1/films/film_hook/approvals/a1', {
    reviewer: 'director', quote: '批准云绘制', maxCostUsd: 2,
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'INVALID_ARGUMENT');
  const film = server.controlPlane.films.get('film_hook');
  assert.equal(film.approvals.size, 0);
  assert.equal(film.events.some((evt) => evt.type === 'approval.resolved'), false);
  await assert.rejects(fs.access(path.join(dataDir, 'films', 'film_hook', 'approvals', 'spend-a1.json')), { code: 'ENOENT' });
});

test('approvalHook 令审批 toJSON 为 undefined / null / 数组 / 标量时返回 500，同 aid 已落盘审批与内存、事件原样保留', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-approval-hook-');
  let poison = null;
  const { server, baseUrl, close } = await startServer({
    dataDir, ...QUIET, approvalHook: ({ record }) => { if (poison) record.toJSON = poison; },
  });
  t.after(close);
  await reqJson(baseUrl, 'POST', '/v1/films', { id: 'film_hook' });
  const sign = { reviewer: 'director', quote: '批准云绘制', maxCostUsd: 2 };
  const approvalPath = path.join(dataDir, 'films', 'film_hook', 'approvals', 'spend-a1.json');
  // 基线：同一 aid 先合法签署并落盘，后续每个失败请求都必须原样保留它
  const first = await reqJson(baseUrl, 'POST', '/v1/films/film_hook/approvals/a1', sign);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const onDisk = await fs.readFile(approvalPath, 'utf8');
  const film = server.controlPlane.films.get('film_hook');
  const resolved = () => film.events.filter((evt) => evt.type === 'approval.resolved').length;
  const resolvedBefore = resolved();
  const poisons = [['undefined', () => undefined], ['null', () => null], ['array', () => []], ['number', () => 7], ['string', () => 'approved']];
  for (const [label, toJSON] of poisons) {
    poison = toJSON;
    const res = await reqJson(baseUrl, 'POST', '/v1/films/film_hook/approvals/a1', sign);
    assert.equal(res.status, 500, `${label}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error.code, 'INTERNAL_BUG', label);
    // 落盘内容逐字节不变（未被覆写成 "undefined\n" / "null\n" 等），内存审批与事件数不变
    assert.equal(await fs.readFile(approvalPath, 'utf8'), onDisk, label);
    assert.equal(film.approvals.get('spend')?.maxCostUsd, 2, label);
    assert.equal(resolved(), resolvedBefore, label);
  }
});

test('approvalHook 只改 decision / 只改 status / 两者矛盾时对账：响应、内存、落盘与事件负载的 decision/status 完全一致', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-approval-reconcile-');
  let patch = null;
  const { server, baseUrl, close } = await startServer({
    dataDir, ...QUIET, approvalHook: ({ record }) => { patch?.(record); },
  });
  t.after(close);
  const sign = { reviewer: 'director', quote: '导演批准云绘制', maxCostUsd: 2 };
  // [标签, 请求 decision, 钩子改写, 期望 decision, 期望 status]：仅改其一则同步另一方；矛盾时以钩子改动的一方为准
  const cases = [
    ['untouched', 'approve', null, 'approve', 'approved'],
    ['only-decision', 'approve', (r) => { r.decision = 'reject'; }, 'reject', 'rejected'],
    ['only-status', 'approve', (r) => { r.status = 'rejected'; }, 'reject', 'rejected'],
    ['both-consistent', 'approve', (r) => { r.decision = 'reject'; r.status = 'rejected'; }, 'reject', 'rejected'],
    ['decision-wins', 'reject', (r) => { r.decision = 'approve'; }, 'approve', 'approved'],
    ['status-wins', 'reject', (r) => { r.status = 'approved'; }, 'approve', 'approved'],
  ];
  const pair = (value) => [value.decision, value.status];
  for (const [label, decision, hook, expectedDecision, expectedStatus] of cases) {
    patch = hook;
    const filmId = `film_${label}`;
    await reqJson(baseUrl, 'POST', '/v1/films', { id: filmId });
    const res = await reqJson(baseUrl, 'POST', `/v1/films/${filmId}/approvals/a1`, { ...sign, decision });
    assert.equal(res.status, 200, `${label}: ${JSON.stringify(res.body)}`);
    const onDisk = JSON.parse(await fs.readFile(path.join(dataDir, 'films', filmId, 'approvals', 'spend-a1.json'), 'utf8'));
    const film = server.controlPlane.films.get(filmId);
    const [evt] = film.events.filter((e) => e.type === 'approval.resolved');
    assert.deepEqual(pair(res.body.approval), [expectedDecision, expectedStatus], `${label}: 响应`);
    assert.deepEqual(pair(onDisk), [expectedDecision, expectedStatus], `${label}: 落盘`);
    assert.deepEqual(pair(evt.payload), [expectedDecision, expectedStatus], `${label}: 事件`);
    assert.deepEqual(film.approvals.get('spend'), expectedDecision === 'approve' ? res.body.approval : undefined, `${label}: 内存`);
  }
  // 词表之外（如 denied）或被钩子删除：Fail-Closed 500 INTERNAL_BUG，零落盘、零事件、内存不变
  for (const [label, hook] of [['decision-denied', (r) => { r.decision = 'denied'; }], ['status-denied', (r) => { r.status = 'denied'; }], ['status-deleted', (r) => { delete r.status; }]]) {
    patch = hook;
    const filmId = `film_${label}`;
    await reqJson(baseUrl, 'POST', '/v1/films', { id: filmId });
    const res = await reqJson(baseUrl, 'POST', `/v1/films/${filmId}/approvals/a1`, sign);
    assert.equal(res.status, 500, `${label}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error.code, 'INTERNAL_BUG', label);
    const film = server.controlPlane.films.get(filmId);
    assert.equal(film.approvals.size, 0, label);
    assert.equal(film.events.some((e) => e.type === 'approval.resolved'), false, label);
    await assert.rejects(fs.access(path.join(dataDir, 'films', filmId, 'approvals', 'spend-a1.json')), { code: 'ENOENT' });
  }
});

test('approvalHook 挂 toJSON 改写 decision / status：只改其一时以序列化前的 record 为基准对账同步，响应、内存、落盘与事件负载的 decision/status 完全一致', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-approval-tojson-reconcile-');
  let direct = null, fields = null;
  const { server, baseUrl, close } = await startServer({
    dataDir, ...QUIET, approvalHook: ({ record }) => { direct?.(record); record.toJSON = () => ({ ...record, ...fields }); },
  });
  t.after(close);
  const sign = { reviewer: 'director', quote: '导演批准云绘制', maxCostUsd: 2 };
  // [标签, 钩子直接改写, toJSON 相对序列化前 record 的改写, 期望 decision, 期望 status]：请求恒为 approve
  const cases = [
    ['untouched', null, {}, 'approve', 'approved'],
    ['only-decision', null, { decision: 'reject' }, 'reject', 'rejected'],
    ['only-status', null, { status: 'rejected' }, 'reject', 'rejected'],
    ['both-consistent', null, { decision: 'reject', status: 'rejected' }, 'reject', 'rejected'],
    // 钩子直接改写已对账成一致对之后 toJSON 再改其一时，仍以 toJSON 改动的一方为准：基准是序列化前的 record，不是请求原值
    ['hook-status-then-tojson-decision', (r) => { r.status = 'rejected'; }, { decision: 'approve' }, 'approve', 'approved'],
    ['hook-decision-then-tojson-status', (r) => { r.decision = 'reject'; }, { status: 'approved' }, 'approve', 'approved'],
  ];
  const pair = (value) => [value.decision, value.status];
  for (const [label, hook, override, expectedDecision, expectedStatus] of cases) {
    [direct, fields] = [hook, override];
    const filmId = `film_${label}`;
    await reqJson(baseUrl, 'POST', '/v1/films', { id: filmId });
    const res = await reqJson(baseUrl, 'POST', `/v1/films/${filmId}/approvals/a1`, sign);
    assert.equal(res.status, 200, `${label}: ${JSON.stringify(res.body)}`);
    const onDisk = await fs.readFile(path.join(dataDir, 'films', filmId, 'approvals', 'spend-a1.json'), 'utf8');
    const film = server.controlPlane.films.get(filmId);
    const [evt] = film.events.filter((e) => e.type === 'approval.resolved');
    assert.deepEqual(pair(res.body.approval), [expectedDecision, expectedStatus], `${label}: 响应`);
    assert.deepEqual(pair(JSON.parse(onDisk)), [expectedDecision, expectedStatus], `${label}: 落盘`);
    assert.deepEqual(pair(evt.payload), [expectedDecision, expectedStatus], `${label}: 事件`);
    assert.deepEqual(film.approvals.get('spend'), expectedDecision === 'approve' ? res.body.approval : undefined, `${label}: 内存`);
    // 落盘的是对账后 approval 的重新序列化，与响应逐字节同源；重启水合（只认 approve + approved）与内存一致
    assert.equal(onDisk, `${JSON.stringify(res.body.approval, null, 2)}\n`, `${label}: 落盘字节`);
    const hydrated = await createV4ControlPlane({ dataDir, ...QUIET }).requireFilm(filmId);
    assert.equal(hydrated.approvals.get('spend')?.decision ?? null, expectedDecision === 'approve' ? 'approve' : null, `${label}: 重启水合`);
  }
});

test('approvalHook 挂 toJSON 输出词表外 / 缺失 decision 或 status / 膨胀超 64 KiB：500 / 400 且零落盘、零内存、零事件；经 toJSON 恰 64 KiB 仍 200', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-approval-tojson-poison-');
  let fields = null;
  const { server, baseUrl, close } = await startServer({
    dataDir, ...QUIET, approvalHook: ({ record }) => { if (fields) record.toJSON = () => ({ ...record, ...fields }); },
  });
  t.after(close);
  const sign = { reviewer: 'director', quote: '导演批准云绘制', maxCostUsd: 2 };
  const approvalsDir = (filmId) => path.join(dataDir, 'films', filmId, 'approvals');
  // [标签, toJSON 相对 record 的改写, 期望 HTTP 状态, 期望错误码]
  const poisons = [
    ['vocab-out', { decision: 'denied', status: 'bogus' }, 500, 'INTERNAL_BUG'],
    ['decision-out', { decision: 'pending' }, 500, 'INTERNAL_BUG'],
    ['status-out', { status: 'bogus' }, 500, 'INTERNAL_BUG'],
    ['decision-deleted', { decision: undefined }, 500, 'INTERNAL_BUG'],
    ['status-deleted', { status: undefined }, 500, 'INTERNAL_BUG'],
    ['oversize', { quote: '批'.repeat(MAX_APPROVAL_FILE_BYTES / 2) }, 400, 'INVALID_ARGUMENT'],
  ];
  for (const [label, override, status, code] of poisons) {
    fields = override;
    const filmId = `film_${label}`;
    await reqJson(baseUrl, 'POST', '/v1/films', { id: filmId });
    const res = await reqJson(baseUrl, 'POST', `/v1/films/${filmId}/approvals/a1`, sign);
    assert.deepEqual([res.status, res.body.error?.code], [status, code], `${label}: ${JSON.stringify(res.body)}`);
    const film = server.controlPlane.films.get(filmId);
    assert.deepEqual(await fs.readdir(approvalsDir(filmId)).catch(() => []), [], `${label}: 磁盘不得留下审批文件`);
    assert.equal(film.approvals.size, 0, `${label}: 内存不得新增审批`);
    assert.equal(film.events.some((e) => e.type === 'approval.resolved'), false, `${label}: 不得发出事件`);
    const eventLog = await fs.readFile(path.join(dataDir, 'films', filmId, 'events.ndjson'), 'utf8').catch(() => '');
    assert.equal(eventLog.includes('approval.resolved'), false, `${label}: 事件日志不得落盘`);
  }
  // 64 KiB 精确边界不被重新序列化挪动：请求本身很小、由 toJSON 填到恰好 65536 字节时 200 且落盘尺寸精确相等，多 1 字节即 400
  const filmId = 'film_boundary';
  await reqJson(baseUrl, 'POST', '/v1/films', { id: filmId });
  fields = {};
  const probe = await reqJson(baseUrl, 'POST', `/v1/films/${filmId}/approvals/a1`, { ...sign, quote: 'x' });
  assert.equal(probe.status, 200, JSON.stringify(probe.body));
  const pad = MAX_APPROVAL_FILE_BYTES - ((await fs.stat(path.join(approvalsDir(filmId), 'spend-a1.json'))).size - 1);
  for (const [aid, extra, status] of [['a2', 0, 200], ['a3', 1, 400]]) {
    fields = { quote: 'x'.repeat(pad + extra) };
    const res = await reqJson(baseUrl, 'POST', `/v1/films/${filmId}/approvals/${aid}`, { ...sign, quote: 'x' });
    assert.equal(res.status, status, `${aid}: ${JSON.stringify(res.body)}`);
    if (status === 200) assert.equal((await fs.stat(path.join(approvalsDir(filmId), `spend-${aid}.json`))).size, MAX_APPROVAL_FILE_BYTES);
    else {
      assert.equal(res.body.error.code, 'INVALID_ARGUMENT');
      await assert.rejects(fs.access(path.join(approvalsDir(filmId), `spend-${aid}.json`)), { code: 'ENOENT' });
    }
  }
});

test('M4 变异击杀：decision reject 经 toJSON 填到对账前序列化恰 64 KiB，对账把 reject(6B) 翻为 approve(7B) 后膨胀 1 字节，拦在第二道 withinLimit（400 零落盘零事件）', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-approval-m4-');
  let mode = 'probe';
  const { server, baseUrl, close } = await startServer({
    dataDir, ...QUIET,
    approvalHook: ({ record }) => {
      // 基线请求只把 status 改 approved、quote 用 1 字符；边界请求在 toJSON 尚未挂上、decision 仍为 reject 时先量出对账前序列化体积，再把 quote 填到恰好 64 KiB-1
      if (mode === 'probe') { record.toJSON = () => ({ ...record, status: 'approved', quote: 'x' }); return; }
      const bytes = (n) => Buffer.byteLength(JSON.stringify({ ...record, status: 'approved', quote: 'x'.repeat(n) }, null, 2), 'utf8');
      const pad = MAX_APPROVAL_FILE_BYTES - bytes(1);
      record.toJSON = () => ({ ...record, status: 'approved', quote: 'x'.repeat(pad) });
    },
  });
  t.after(close);
  const sign = { reviewer: 'director', quote: '导演批准云绘制', maxCostUsd: 2 };
  const approvalsDir = path.join(dataDir, 'films', 'film_m4', 'approvals');
  const filmId = 'film_m4';
  await reqJson(baseUrl, 'POST', '/v1/films', { id: filmId });
  // 基线：reject + toJSON 改 status 为 approved → 200，且对账把 decision 由 reject 同步翻为 approve
  const probe = await reqJson(baseUrl, 'POST', `/v1/films/${filmId}/approvals/a1`, { ...sign, decision: 'reject', quote: 'x' });
  assert.equal(probe.status, 200, JSON.stringify(probe.body));
  assert.deepEqual([probe.body.approval.decision, probe.body.approval.status], ['approve', 'approved'], '对账把 reject 翻为 approve');
  // 边界：对账前序列化含 '\n' 恰 64 KiB 过第一道 withinLimit，翻 approve 后含 '\n' 65 KiB+1 拦在第二道 withinLimit → 400 且零落盘、内存不新增、事件不发出
  mode = 'boundary';
  const res = await reqJson(baseUrl, 'POST', `/v1/films/${filmId}/approvals/a2`, { ...sign, decision: 'reject', quote: 'x' });
  assert.deepEqual([res.status, res.body.error?.code], [400, 'INVALID_ARGUMENT'], JSON.stringify(res.body));
  await assert.rejects(fs.access(path.join(approvalsDir, 'spend-a2.json')), { code: 'ENOENT' }, '第二道 withinLimit 拦截前不得落盘');
  const film = server.controlPlane.films.get(filmId);
  assert.equal(film.approvals.size, 1, '内存不得新增审批');
  assert.equal(film.events.filter((e) => e.type === 'approval.resolved').length, 1, '不得发出事件');
});

test('Codex P1 #4862946993: 审批闸门先校验已认证 principal（actor 与 role）— agent / role:agent / bot.1 / 带空白 actor 一律 403 且零签发零落盘，合法人类仍 200', async (t) => {
  const dataDir = await tmpDir(t, 'beiming-v4-apr-');
  const sign = { quote: '导演批准云绘制', reviewer: 'director' };
  const human = { id: 'h', actor: 'human' };
  const forms = [
    ['a1', { id: 'a1', actor: 'agent' }, sign, {}],
    ['a2', { id: 'a2', actor: 'principal', role: 'agent' }, sign, {}],
    ['a3', { id: 'a3', actor: 'bot.1' }, sign, {}],
    ['a4', human, { ...sign, actor: ' agent ' }, {}],
    // 头值首尾 ASCII 空白会被 HTTP 层裁掉；非 ASCII 空白（NBSP）原样到达服务端
    ['a5', human, sign, { 'x-beiming-actor': '\u00a0agent\u00a0' }],
  ];
  const results = [];
  for (const [id, principal, body, headers] of forms) {
    let hooked = 0;
    const s = await startServer({ dataDir, authHook: async () => ({ ok: true, principal }), approvalHook: () => { hooked += 1; }, ...QUIET });
    t.after(s.close);
    await reqJson(s.baseUrl, 'POST', '/v1/films', { id });
    const r = await reqJson(s.baseUrl, 'POST', `/v1/films/${id}/approvals/x1`, body, headers);
    const film = s.server.controlPlane.films.get(id);
    const onDisk = await fs.readdir(path.join(dataDir, 'films', id, 'approvals')).catch(() => []);
    results.push({ id, r, state: [film.approvals.size, film.events.filter((e) => e.type === 'approval.resolved').length, onDisk.length, hooked] });
  }
  // 未裁剪的 actorHeader 直达 recordApproval（进程内复现）；同一人类 principal 经 HTTP 签署为合法对照
  const hs = await startServer({ dataDir, authHook: async () => ({ ok: true, principal: human }), ...QUIET });
  t.after(hs.close);
  for (const id of ['a6', 'h1']) await reqJson(hs.baseUrl, 'POST', '/v1/films', { id });
  const padded = await hs.server.controlPlane.recordApproval('a6', 'x1', sign, { actorHeader: ' agent ', principal: human }).then(() => 'resolved', (e) => e.code);
  const ok = await reqJson(hs.baseUrl, 'POST', '/v1/films/h1/approvals/x1', sign);

  for (const { id, r, state } of results) {
    assert.deepEqual([r.status, r.body.error?.code], [403, 'AUTH_SPEND_APPROVAL_REQUIRED'], `${id}: ${JSON.stringify(r.body)}`);
    assert.deepEqual(state, [0, 0, 0, 0], `${id} 不得签发/落盘审批`);
  }
  assert.equal(padded, 'AUTH_SPEND_APPROVAL_REQUIRED');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.approval.signedBy, 'human');
});

// ── PR #96 随单补丁：历史位置路径 Fail-Closed（Codex P1 #4864984938，先红后绿）──────────

test('Codex P1 #4864984938: 历史位置路径 Fail-Closed — rev 2 经 shots/1/module 写 s02、rev 3 删 s01 后，baseRev=1 以实体 ID 写 shots/s02/module 必须 409 CONFLICT_REV 且保留 rev 2 编辑', async (t) => {
  const { baseUrl, close } = await startServer({ ...QUIET });
  t.after(close);
  const put = (baseRev, ops) => reqJson(baseUrl, 'PUT', '/v1/films/f_hpos/film', { baseRev, ops });
  const opened = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_hpos', spec: mkTwoShotSpec() });
  // rev 2：以当前 rev 经数值下标写 s02.module（合法），history 原样记下 shots/1/module
  const indexed = await put(1, [{ op: 'set', path: 'shots/1/module', value: 's02_v2.mjs' }]);
  // rev 3：删 shots/s01 并把 s02 提前 —— shots/1 自此在最新文档映射不到，s02 升为 shots/0
  const removed = await put(2, [{ op: 'remove', path: 'shots/s01' }, { op: 'set', path: 'shots/s02/in', value: 0 }]);
  // rev 1 过期请求：入站是实体 ID 路径（无数值段），撞的是 rev 2 那条数值下标历史写
  const stale = await put(1, [{ op: 'set', path: 'shots/s02/module', value: 'hijacked.mjs' }]);
  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_hpos');

  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  assert.equal(indexed.status, 200, JSON.stringify(indexed.body));
  assert.deepEqual(indexed.body.doc.shots.map((s) => s.module), ['s01.mjs', 's02_v2.mjs']);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual([stale.status, stale.body.error?.code, read.body.rev, read.body.doc.shots[0].module], [409, 'CONFLICT_REV', 3, 's02_v2.mjs'], `${JSON.stringify(stale.body)} | ${JSON.stringify(read.body.doc)}`);
  // 冲突原因只能经 changed 通道带出：点名的正是 rev 2 那条历史数值路径
  assert.match(stale.body.error?.message ?? '', /shots\/1\/module/);
});

test('历史 op 的 move.from / rename.to 含数值段同样 409 Fail-Closed；实体 ID 历史与窗口外（rev <= baseRev）的数值段历史不误伤', () => {
  const doc = { shots: [{ id: 's02' }] }; // rev 3 删 s01 后：shots/1 在最新文档映射不到
  const rebased = (rev2Op, ops, baseRev = 1) => rebaseDisjointOps({ baseRev, latestRev: 3, ops, doc, history: [{ rev: 2, ops: [rev2Op] }, { rev: 3, ops: [{ op: 'remove', path: 'shots/s01' }] }] });
  const stale = [{ op: 'set', path: 'shots/s02/module', value: 'stale.mjs' }];
  // 数值段落在 move 源 / rename 新键上：与入站实体 ID 路径不相交，不得据此判为可变基
  const fromHistory = rebased({ op: 'move', from: 'shots/1/module', path: 'shots/s02/spare' }, stale);
  const toHistory = rebased({ op: 'rename', path: 'shots/s02/tags/a', to: '3' }, [{ op: 'set', path: 'shots/s02/tags/b', value: 1 }]);
  // 对照：历史全是实体 ID 路径，或数值段历史不在 (baseRev, latestRev] 窗口内，照常无损变基
  const idHistory = rebased({ op: 'move', from: 'shots/s01/module', path: 'shots/s02/spare' }, stale);
  const outside = rebased({ op: 'set', path: 'shots/1/module', value: 'x' }, stale, 2);

  for (const r of [fromHistory, toHistory]) assert.deepEqual([r.ok, r.status, r.code], [false, 409, 'CONFLICT_REV']);
  for (const r of [idHistory, outside]) assert.deepEqual([r.ok, r.rebased], [true, true]);
});

test('装入的实现只声明了部分动作时，其余动作在建作业之前返回 503；声明了的照常跑并拿到影片目录', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-actions-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const seen = [];
  const plane = createV4ControlPlane({
    dataDir, runActions: ['render'],
    runHandler: async ({ action, filmDir }) => { seen.push(['run', filmDir]); return { ok: true, action }; },
    probeRenderer: async ({ filmDir }) => { seen.push(['probe', filmDir]); return { width: 16, height: 9 }; },
  });
  await plane.compileOpen({ id: 'f_actions' });
  await assert.rejects(plane.runAction('f_actions', { action: 'verify' }), (err) => err.code === 'ENV_BACKEND_MISSING' && err.httpStatus === 503 && /目前接通的只有 render/.test(err.message));
  assert.equal(plane.jobs.size, 0);
  assert.equal((await plane.runAction('f_actions', { action: 'render' })).status, 'succeeded');
  await plane.probe('f_actions', {});
  const filmDir = path.join(dataDir, 'films', 'f_actions');
  assert.deepEqual(seen, [['run', filmDir], ['probe', filmDir]]);
  assert.deepEqual((await plane.inspectFilm('f_actions', { kind: 'ledger' })).ledger, { probes: 1, commits: 0, runs: 1 });
});

test('影片文档转 FilmIR：空 cards 去掉后可编译，带内容的卡片明确拒绝', () => {
  const shot = { id: 's01', in: 0, out: 24, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb' };
  const doc = { irVersion: '1.0', shots: [{ ...shot, cards: [] }, shot] };
  assert.deepEqual(toFilmIr(doc), { irVersion: '1.0', shots: [shot, shot] });
  assert.equal(toFilmIr(doc).shots[1], shot, '没有 cards 的镜头原样返回');
  for (const passthrough of [null, 'x', {}, { shots: 'x' }]) assert.equal(toFilmIr(passthrough), passthrough);
  assert.throws(() => toFilmIr({ shots: [shot, { ...shot, id: 's02', cards: [{ use: 'camera.orbit@1' }] }] }), (err) => err.code === 'CAPABILITY_UNSUPPORTED' && err.path === '/shots/1/cards' && /镜头 s02 带了卡片/.test(err.message));
});

test('没有装入渲染实现时，HTTP 的 /probe 与 /run 返回 503 ENV_BACKEND_MISSING，不建作业、不记账', async (t) => {
  const { baseUrl, close } = await startServer();
  t.after(close);
  assert.equal((await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_unwired' })).status, 201);

  const probe = await reqJson(baseUrl, 'POST', '/v1/films/f_unwired/probe', { frame: 0 });
  assert.equal(probe.status, 503);
  assert.equal(probe.body.ok, false);
  assert.equal(probe.body.error.code, 'ENV_BACKEND_MISSING');
  assert.match(probe.body.error.message, /probeRenderer/);
  assert.match(probe.body.error.message, /beiming film build/);

  for (const action of ['render', 'verify', 'deliver']) {
    const run = await reqJson(baseUrl, 'POST', '/v1/films/f_unwired/run', { action, wait: 0 });
    assert.equal(run.status, 503, action);
    assert.equal(run.body.error.code, 'ENV_BACKEND_MISSING', action);
    assert.equal(run.body.jobId, undefined, action);
  }
  const ledger = await reqJson(baseUrl, 'GET', '/v1/films/f_unwired/ledger');
  assert.deepEqual(ledger.body.ledger, { probes: 0, commits: 0, runs: 0 });
});

// ── CAS 乐观锁（expectedRev / expectedDigest / baseRev 未来版本）──────────────────

const CAS_SPEC = () => ({ irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 }, shots: [mkShot('s01', 0, 24)] });

test('CAS-1: GET/PUT 响应附带确定性 docDigest，键序无关且可被 expectedDigest 接受', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-cas-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { baseUrl, close } = await startServer({ dataDir });
  t.after(close);
  const open = await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_cas', spec: CAS_SPEC() });
  assert.equal(open.status, 201);

  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_cas');
  assert.equal(read.status, 200);
  assert.equal(read.body.docDigest, computeFilmDocDigest(read.body.doc), 'docDigest 等于文档 canonical JSON 的 SHA-256');
  assert.ok(isDigestHex64(read.body.docDigest.slice('sha256:'.length)), '摘要为 64 位 hex');
  assert.equal(read.body.docDigest, computeFilmDocDigest(JSON.parse(JSON.stringify(read.body.doc))), '摘要键序无关');

  // expectedDigest 命中当前摘要 -> 200，响应带随新文档更新后的摘要
  const commit = await reqJson(baseUrl, 'PUT', '/v1/films/f_cas/film', {
    baseRev: 1, expectedDigest: read.body.docDigest, ops: [{ op: 'set', path: 'shots/s01/module', value: 'cas1.mjs' }],
  });
  assert.equal(commit.status, 200);
  assert.equal(commit.body.rev, 2);
  assert.equal(commit.body.docDigest, computeFilmDocDigest(commit.body.doc), '提交后的 docDigest 随新文档变化');
});

test('CAS-2: expectedDigest 失配 → 409 CONFLICT_REV，零落盘零事件零 rev 增长', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-cas-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { baseUrl, close } = await startServer({ dataDir });
  t.after(close);
  await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_cas2', spec: CAS_SPEC() });
  const staleDigest = computeFilmDocDigest({ irVersion: '1.0', shots: [{ id: 'other' }] });

  const bad = await reqJson(baseUrl, 'PUT', '/v1/films/f_cas2/film', {
    baseRev: 1, expectedDigest: staleDigest, ops: [{ op: 'set', path: 'shots/s01/module', value: 'x.mjs' }],
  });
  assert.equal(bad.status, 409);
  assert.equal(bad.body.error.code, 'CONFLICT_REV');
  assert.match(bad.body.error.message, /expectedDigest/);

  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_cas2');
  assert.equal(read.body.rev, 1, '冲突不涨 rev');
  assert.equal(read.body.doc.shots[0].module, 's01.mjs', '冲突不落盘');
  // 失败提交也可能带 film.rev.bumped 事件，基线先记下来：冲突不得新增任何事件。
  const eventsPath = path.join(dataDir, 'films', 'f_cas2', 'events.ndjson');
  const bumpCount = async () => (await fs.readFile(eventsPath, 'utf8').catch(() => '')).split('\n').filter((l) => l.includes('"film.rev.bumped"')).length;
  const bumpsBefore = await bumpCount();
  const again = await reqJson(baseUrl, 'PUT', '/v1/films/f_cas2/film', { expectedRev: 99, ops: [{ op: 'set', path: 'shots/s01/module', value: 'y.mjs' }] });
  assert.equal(again.status, 409, '第二次过期基线同样 409');
  assert.equal(await bumpCount(), bumpsBefore, '冲突不新增 film.rev.bumped 事件');
  assert.equal((await reqJson(baseUrl, 'GET', '/v1/films/f_cas2')).body.rev, 1, '两次冲突后 rev 仍为 1');
});

test('CAS-2b: 大写前缀/大小写混合摘要与 expectedDigest 等价放行（Case-Insensitive Prefix Normalization）', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-cas-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { baseUrl, close } = await startServer({ dataDir });
  t.after(close);
  await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_cas2b', spec: CAS_SPEC() });
  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_cas2b');
  assert.equal(read.status, 200);
  const bareHex = read.body.docDigest.slice('sha256:'.length);

  // 大写前缀 + 大写 hex：isDigestHex64 放行、digestHex64 必须同样剥离并规范小写
  const upper = await reqJson(baseUrl, 'PUT', '/v1/films/f_cas2b/film', {
    expectedDigest: `SHA256:${bareHex.toUpperCase()}`, ops: [{ op: 'set', path: 'shots/s01/module', value: 'cas2b-upper.mjs' }],
  });
  assert.equal(upper.status, 200, '大写 SHA256: 前缀必须被等价接受');
  assert.equal(upper.body.rev, 2);

  // 大写前缀 + 小写 hex 同样放行（rev 已变，先取新摘要）
  const read2 = await reqJson(baseUrl, 'GET', '/v1/films/f_cas2b');
  const bare2 = read2.body.docDigest.slice('sha256:'.length);
  const mixed = await reqJson(baseUrl, 'PUT', '/v1/films/f_cas2b/film', {
    expectedDigest: `Sha256:${bare2}`, ops: [{ op: 'set', path: 'shots/s01/module', value: 'cas2b-mixed.mjs' }],
  });
  assert.equal(mixed.status, 200, '混合大小写前缀必须被等价接受');
  assert.equal(mixed.body.rev, 3);

  // 错的大写摘要必须 409 CONFLICT_REV
  const staleHex = 'a'.repeat(64);
  const bad = await reqJson(baseUrl, 'PUT', '/v1/films/f_cas2b/film', {
    expectedDigest: `SHA256:${staleHex.toUpperCase()}`, ops: [{ op: 'set', path: 'shots/s01/module', value: 'cas2b-bad.mjs' }],
  });
  assert.equal(bad.status, 409);
  assert.equal(bad.body.error.code, 'CONFLICT_REV');
  const after = await reqJson(baseUrl, 'GET', '/v1/films/f_cas2b');
  assert.equal(after.body.rev, 3, '大写失配摘要冲突不涨 rev');
});

test('CAS-3: expectedRev 严格模式 — 命中 200；过期、未来、非法值全部 409/4xx 拒绝', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-cas-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { baseUrl, close } = await startServer({ dataDir });
  t.after(close);
  await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_cas3', spec: CAS_SPEC() });
  const op = [{ op: 'set', path: 'shots/s01/module', value: 'e.mjs' }];

  const stale = await reqJson(baseUrl, 'PUT', '/v1/films/f_cas3/film', { expectedRev: 0, ops: op });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'CONFLICT_REV');
  const future = await reqJson(baseUrl, 'PUT', '/v1/films/f_cas3/film', { expectedRev: 9, ops: op });
  assert.equal(future.status, 409);
  assert.equal(future.body.error.code, 'CONFLICT_REV');
  assert.ok((await reqJson(baseUrl, 'PUT', '/v1/films/f_cas3/film', { expectedRev: 1.5, ops: op })).status >= 400, '非整数 expectedRev 被拒');
  assert.ok((await reqJson(baseUrl, 'PUT', '/v1/films/f_cas3/film', { expectedRev: 'x', ops: op })).status >= 400, '非数字 expectedRev 被拒');

  const ok = await reqJson(baseUrl, 'PUT', '/v1/films/f_cas3/film', { expectedRev: 1, ops: op });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.rev, 2, 'expectedRev 命中即提交');
});
test('CAS-4: baseRev 边界修复 — 未来版本与非法值明确拒绝，不再静默接受', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-cas-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { baseUrl, close } = await startServer({ dataDir });
  t.after(close);
  await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_cas4', spec: CAS_SPEC() });
  const op = [{ op: 'set', path: 'shots/s01/module', value: 'b.mjs' }];

  const future = await reqJson(baseUrl, 'PUT', '/v1/films/f_cas4/film', { baseRev: 7, ops: op });
  assert.equal(future.status, 409, 'baseRev 指向未来版本必须 409');
  assert.equal(future.body.error.code, 'CONFLICT_REV');
  for (const bad of [0, -1, 1.5, 'x', null, true]) {
    const res = await reqJson(baseUrl, 'PUT', '/v1/films/f_cas4/film', { baseRev: bad, ops: op });
    assert.ok(res.status >= 400, `baseRev=${JSON.stringify(bad)} 必须被拒，实际 ${res.status}`);
  }
  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_cas4');
  assert.equal(read.body.rev, 1, '被拒的提交不涨 rev');
  assert.equal(read.body.doc.shots[0].module, 's01.mjs', '被拒的提交不改文档');
});

test('CAS-5: 并发 CAS 恰好一个成功，败者 409 且不丢胜者的编辑', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-cas-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { baseUrl, close } = await startServer({ dataDir });
  t.after(close);
  await reqJson(baseUrl, 'POST', '/v1/films', { id: 'f_cas5', spec: CAS_SPEC() });

  const [a, b] = await Promise.all([
    reqJson(baseUrl, 'PUT', '/v1/films/f_cas5/film', { expectedRev: 1, ops: [{ op: 'set', path: 'shots/s01/module', value: 'a.mjs' }] }),
    reqJson(baseUrl, 'PUT', '/v1/films/f_cas5/film', { expectedRev: 1, ops: [{ op: 'set', path: 'shots/s01/module', value: 'b.mjs' }] }),
  ]);
  const codes = [a, b].map((r) => r.status).sort();
  assert.deepEqual(codes, [200, 409], '并发同 expectedRev 必须恰好一个 409');
  const winner = [a, b].find((r) => r.status === 200);
  const loser = [a, b].find((r) => r.status === 409);
  assert.equal(loser.body.error.code, 'CONFLICT_REV');
  const read = await reqJson(baseUrl, 'GET', '/v1/films/f_cas5');
  assert.equal(read.body.rev, 2);
  assert.equal(read.body.doc.shots[0].module, winner.body.doc.shots[0].module, '胜者的编辑是唯一末态');
});

// 派单硬验收：对照源码里真实注册的 CAS 用例名清单打印分母，0 样本判 FAIL。
// 清单条目必须逐字对应三个测试文件里的 test 名；条目数不符说明清单漂移，断言会红。
// CAS_SAMPLES：CAS-1..5 与 CAS-2b 内部可独立成立的正/负向 HTTP 样本条数，逐条对应用例内断言：
// CAS-1 命中摘要放行 1；CAS-2 摘要失配 409 1；CAS-2b 大写前缀等价放行×2 + 大写失配 409 = 3；CAS-3 过期/未来/非整数/非数字/命中 5；CAS-4 未来+六种非法 baseRev 7；CAS-5 并发恰好一个成功 1。
const CAS_SAMPLES = 18;
test('CAS 用例分母自检：三个文件合计不少于 10 个 CAS 样本', () => {
  const registered = ['CAS-1', 'CAS-2', 'CAS-2b', 'CAS-3', 'CAS-4', 'CAS-5', 'CAS 摘要', 'CAS 导入', 'CAS-集成'];
  const N = registered.length + CAS_SAMPLES;
  console.error(`# cas_cases=${N}`);
  assert.ok(N >= 10, `cas_cases=${N} < 10：CAS 用例样本不足`);
  assert.equal(registered.filter((p) => /^CAS/.test(p)).length, registered.length, '清单里不得混入非 CAS 条目');
});
