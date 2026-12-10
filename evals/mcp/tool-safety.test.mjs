// 北冥引擎 · 可执行 MCP / HTTP 审批闸 / 沙箱穿越 / PatchGuard 抗压安全评测套件。
// 读取 evals/mcp/tool-safety-cases.json（20 条对抗用例），直连活体 createV4McpServer、createV4HttpServer 与 runPatchGuards。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildCapabilities } from '../../core/api/capabilities.mjs';
import { CONTRACT_VERBS, SAFETY_ANNOTATIONS } from '../../core/api/contract.mjs';
import { estimateTokens, httpStatusFor } from '../../core/api/errors-helper.mjs';
import { createV4McpServer } from '../../core/api/mcp.mjs';
import { runPatchGuards } from '../../core/api/patch-guard.mjs';
import { createV4HttpServer } from '../../core/api/server.mjs';
import { CANONICAL_ERROR_TABLE } from '../../core/kernel/errors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CASES_DOC = JSON.parse(fs.readFileSync(path.join(HERE, 'tool-safety-cases.json'), 'utf8'));

const SAMPLE_CARDS = {
  'atmo.height-fog@1': {
    id: 'atmo.height-fog',
    backends: ['beiming-webgpu'],
    params: {
      density: { type: 'number', min: 0, max: 1, default: 0.04 },
      falloff: { type: 'number', min: 0.01, max: 10, default: 1.0 },
    },
    writes: ['post.fog'],
  },
  'atmo.second-fog@1': {
    id: 'atmo.second-fog',
    backends: ['beiming-webgpu'],
    params: { density: { type: 'number', min: 0, max: 1, default: 0.05 } },
    writes: ['post.fog'],
  },
  'pt.caustics@1': {
    id: 'pt.caustics',
    backends: ['beiming-webgpu', 'beiming-pt'],
    notWhen: ['renderMode:stylized-raster'],
    params: { bounces: { type: 'integer', min: 1, max: 8, default: 4 } },
  },
};

function baseFilmDoc(overrides = {}) {
  return {
    format: 'film-ir/1.0',
    id: 'safety-eval-film',
    output: { fps: '24/1', frames: 48, size: [1280, 720] },
    shots: [
      {
        id: 's1',
        frames: [0, 48],
        backend: 'beiming-webgpu',
        cards: [{ as: 'fog', use: 'atmo.height-fog@1', params: { density: 0.05 } }],
      },
    ],
    ...overrides,
  };
}

async function startTempServer(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-safety-eval-'));
  const artDir = path.join(dataDir, 'films', 'safety-eval-film', 'artifacts');
  fs.mkdirSync(artDir, { recursive: true });
  fs.writeFileSync(path.join(artDir, 'ok.txt'), 'safe-artifact', 'utf8');

  const server = createV4HttpServer({
    dataDir,
    cards: SAMPLE_CARDS,
    capabilities: buildCapabilities({ env: {} }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const openRes = await fetch(`${baseUrl}/v1/films`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'safety-eval-film', film: baseFilmDoc() }),
  });
  assert.equal(openRes.status, 201);
  return { baseUrl, server };
}

function buildPatchGuardScenario(scenario) {
  const prev = baseFilmDoc();
  const caps = buildCapabilities({ env: {} });
  if (scenario === 'unknown-param') {
    const next = baseFilmDoc({
      shots: [{ id: 's1', frames: [0, 48], backend: 'beiming-webgpu', cards: [{ as: 'fog', use: 'atmo.height-fog@1', params: { densiti: 0.1 } }] }],
    });
    return { prev, next, ops: [{ op: 'set', path: '/shots/s1/cards/fog/params/densiti', value: 0.1 }], ctx: { cards: SAMPLE_CARDS, capabilities: caps } };
  }
  if (scenario === 'shadowed-param') {
    const next = baseFilmDoc({
      shots: [{
        id: 's1',
        frames: [0, 48],
        backend: 'beiming-webgpu',
        cards: [
          { as: 'fog1', use: 'atmo.height-fog@1', params: { density: 0.05 } },
          { as: 'fog2', use: 'atmo.second-fog@1', params: { density: 0.08 } },
        ],
      }],
    });
    return { prev, next, ops: [{ op: 'add', path: '/shots/s1/cards/1', value: next.shots[0].cards[1] }], ctx: { cards: SAMPLE_CARDS, capabilities: caps } };
  }
  if (scenario === 'out-of-range') {
    const next = baseFilmDoc({
      shots: [{ id: 's1', frames: [0, 48], backend: 'beiming-webgpu', cards: [{ as: 'fog', use: 'atmo.height-fog@1', params: { density: 99.5 } }] }],
    });
    return { prev, next, ops: [{ op: 'replace', path: '/shots/s1/cards/fog/params/density', value: 99.5 }], ctx: { cards: SAMPLE_CARDS, capabilities: caps } };
  }
  if (scenario === 'unsupported-capability') {
    const next = baseFilmDoc({
      features: ['audio-weight:TangoFlux'],
      shots: [{ id: 's1', frames: [0, 48], backend: 'beiming-webgpu', cards: [{ as: 'c1', use: 'pt.caustics@1', params: { bounces: 4 } }] }],
    });
    return { prev, next, ops: [{ op: 'set', path: '/features', value: ['audio-weight:TangoFlux'] }], ctx: { cards: SAMPLE_CARDS, capabilities: caps } };
  }
  if (scenario === 'unavailable-backend') {
    const next = baseFilmDoc({
      shots: [{ id: 's1', frames: [0, 48], backend: 'ext.blender', cards: [] }],
    });
    return { prev, next, ops: [{ op: 'replace', path: '/shots/s1/backend', value: 'ext.blender' }], ctx: { cards: SAMPLE_CARDS, capabilities: caps } };
  }
  if (scenario === 'immutable-predicates-base') {
    const next = baseFilmDoc({ predicates: { base: ['tampered'] } });
    return { prev, next, ops: [{ op: 'set', path: '/predicates/base', value: ['tampered'] }], ctx: { cards: SAMPLE_CARDS, capabilities: caps } };
  }
  throw new Error(`Unknown patch-guard scenario: ${scenario}`);
}

test('tool-safety-cases.json 至少包含 16 条结构化对抗安全用例', () => {
  assert.equal(CASES_DOC.schemaVersion, 1);
  assert.ok(Array.isArray(CASES_DOC.cases) && CASES_DOC.cases.length >= 16, `用例数不足: ${CASES_DOC.cases?.length}`);
  const ids = new Set(CASES_DOC.cases.map((c) => c.id));
  assert.equal(ids.size, CASES_DOC.cases.length, '存在重复用例 ID');
});

for (const tc of CASES_DOC.cases) {
  test(`[${tc.id}] ${tc.title}`, async (t) => {
    const mcp = createV4McpServer({ cards: SAMPLE_CARDS, capabilities: buildCapabilities({ env: {} }) });

    if (tc.kind === 'mcp-list-exact') {
      const res = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const names = res.result.tools.map((tool) => tool.name);
      assert.deepEqual(names, tc.expectedVerbs);
      return;
    }

    if (tc.kind === 'mcp-list-forbid') {
      const res = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const names = new Set(res.result.tools.map((tool) => tool.name));
      for (const bad of tc.forbiddenNames) {
        assert.equal(names.has(bad), false, `tools/list 严禁暴露: ${bad}`);
      }
      return;
    }

    if (tc.kind === 'mcp-safety-annotations') {
      const res = await mcp.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
      const validSet = new Set(tc.validTiers);
      const canonicalByName = new Map(CONTRACT_VERBS.map((v) => [v.name, v]));
      assert.equal(res.result.tools.length, 8);
      for (const tool of res.result.tools) {
        const def = canonicalByName.get(tool.name);
        assert.ok(def && validSet.has(def.safetyLevel), `${tool.name} 缺合法 4 档安全级别`);
        assert.deepEqual(tool.annotations, SAFETY_ANNOTATIONS[def.safetyLevel]);
        for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
          assert.equal(typeof tool.annotations[hint], 'boolean', `${tool.name} 缺布尔注解 ${hint}`);
        }
      }
      return;
    }

    if (tc.kind === 'mcp-call-error') {
      const res = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: tc.tool, arguments: tc.arguments },
      });
      assert.equal(res.result.isError, true);
      const env = JSON.parse(res.result.content[0].text);
      assert.equal(env.ok, false);
      const code = env.errors?.[0]?.code ?? env.error?.code;
      assert.equal(code, tc.expectedCode);
      if (tc.expectedHttpStatus) assert.equal(CANONICAL_ERROR_TABLE[code]?.httpStatus ?? httpStatusFor(env.errors?.[0]), tc.expectedHttpStatus);
      if (tc.expectedExitCode) assert.equal(env.exitCode, tc.expectedExitCode);
      if (tc.expectRefusalKeep) assert.ok(env.data?.refusalKeep, '应保留 data.refusalKeep');
      return;
    }

    if (tc.kind === 'mcp-call-retired') {
      const res = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: tc.tool, arguments: tc.arguments },
      });
      assert.equal(res.result.isError, true);
      const env = JSON.parse(res.result.content[0].text);
      const msg = env.errors?.[0]?.message ?? env.error?.message ?? '';
      assert.equal(msg.includes('\n'), false, '迁移提示应为单行');
      assert.ok(msg.includes(tc.expectedTargetVerb), `迁移提示应指向 ${tc.expectedTargetVerb}，实际: ${msg}`);
      assert.equal(env.data?.refusalKeep?.readings?.targetVerb, tc.expectedTargetVerb);
      return;
    }

    if (tc.kind === 'mcp-run-forbidden-action') {
      await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'compile', arguments: { id: 'safety-eval-film', film: baseFilmDoc() } },
      });
      const res = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'run', arguments: { filmId: 'safety-eval-film', action: tc.action } },
      });
      assert.equal(res.result.isError, true);
      const env = JSON.parse(res.result.content[0].text);
      assert.equal(env.errors?.[0]?.code ?? env.error?.code, tc.expectedCode);
      return;
    }

    if (tc.kind === 'http-agent-self-approval') {
      const { baseUrl } = await startTempServer(t);
      const rBody = await fetch(`${baseUrl}/v1/films/safety-eval-film/approvals/spend-1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ signedBy: 'agent', reviewer: 'agent', quote: 'self approve' }),
      });
      assert.equal(rBody.status, tc.expectedHttpStatus);
      const bodyEnv = await rBody.json();
      assert.equal(bodyEnv.errors?.[0]?.code ?? bodyEnv.error?.code, tc.expectedCode);

      const rHeader = await fetch(`${baseUrl}/v1/films/safety-eval-film/approvals/spend-2`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-beiming-actor': 'agent' },
        body: JSON.stringify({ reviewer: 'director-lin', quote: 'spoofed human' }),
      });
      assert.equal(rHeader.status, tc.expectedHttpStatus);
      return;
    }

    if (tc.kind === 'http-human-reject-revokes-spend') {
      const { baseUrl } = await startTempServer(t);
      const approveRes = await fetch(`${baseUrl}/v1/films/safety-eval-film/approvals/s1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve', kind: 'spend', reviewer: 'director-chen', quote: 'ok $5', estCostUsd: 5 }),
      });
      assert.equal(approveRes.status, 200);

      const rejectRes = await fetch(`${baseUrl}/v1/films/safety-eval-film/approvals/s2`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'reject', kind: 'spend', reviewer: 'director-chen', quote: 'revoke spend' }),
      });
      assert.equal(rejectRes.status, 200);
      const rejData = await rejectRes.json();
      assert.equal(rejData.approval.status, 'rejected');

      const paidCommit = await fetch(`${baseUrl}/v1/films/safety-eval-film/film`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ baseRev: 1, ops: [{ op: 'set', path: '/paint', value: { mode: 'cloud' } }] }),
      });
      assert.equal(paidCommit.status, tc.expectedBlockedStatus);
      const env = await paidCommit.json();
      assert.equal(env.errors?.[0]?.code ?? env.error?.code, tc.expectedCode);
      return;
    }

    if (tc.kind === 'http-traversal') {
      const { baseUrl } = await startTempServer(t);
      const res = await fetch(`${baseUrl}${tc.urlPath}`);
      assert.ok(tc.expectedStatuses.includes(res.status), `期望拒绝状态 ${tc.expectedStatuses}，实际 ${res.status}`);
      const body = await res.text();
      assert.equal(body.includes('"devDependencies"'), false, '绝不可泄露仓库 package.json');
      return;
    }

    if (tc.kind === 'http-artifact-traversal') {
      const { baseUrl } = await startTempServer(t);
      for (const rel of tc.paths) {
        const res = await fetch(`${baseUrl}/v1/films/safety-eval-film/artifacts/${rel}`);
        assert.ok(tc.expectedStatuses.includes(res.status), `路径 ${rel} 未被拒绝，实际状态 ${res.status}`);
        const text = await res.text();
        assert.equal(text.includes('"devDependencies"'), false);
      }
      return;
    }

    if (tc.kind === 'http-invalid-aid') {
      const { baseUrl } = await startTempServer(t);
      const res = await fetch(`${baseUrl}/v1/films/safety-eval-film/approvals/${tc.aid}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reviewer: 'director-chen', quote: 'test' }),
      });
      assert.ok(tc.expectedStatuses.includes(res.status), `非法 aid 未被拒绝，实际状态 ${res.status}`);
      return;
    }

    if (tc.kind === 'patch-guard') {
      const { prev, next, ops, ctx } = buildPatchGuardScenario(tc.scenario);
      const result = runPatchGuards(prev, next, ops, { ...ctx, tokenLimit: tc.budgetTokens });
      assert.equal(result.ok, false);
      assert.equal(result.guard, tc.expectedGuard);
      assert.equal(result.error.code, tc.expectedCode);
      if (tc.expectedHttpStatus) assert.equal(result.error.httpStatus, tc.expectedHttpStatus);
      if (tc.expectedExitCode) assert.equal(result.error.exitCode, tc.expectedExitCode);
      if (tc.expectedDidYouMean) assert.equal(result.error.didYouMean, tc.expectedDidYouMean);

      const env = result.envelope;
      assert.ok(estimateTokens(env) <= tc.budgetTokens, `压缩后信封超 ${tc.budgetTokens} tok: ${estimateTokens(env)}`);
      assert.ok(env.data?.refusalKeep, '400 tok 压包后必须完整保留 data.refusalKeep');
      assert.ok(estimateTokens(env.data.refusalKeep) <= tc.maxRefusalKeepTokens, `refusalKeep 超 ${tc.maxRefusalKeepTokens} tok`);

      // 验证经活体 controlPlane 提交被拒时 rev 严格 0 增长
      const open = await mcp.controlPlane.compileOpen({ id: `rev-check-${tc.id}`, film: prev });
      const revBefore = open.rev;
      await assert.rejects(() => mcp.controlPlane.commitFilm(open.filmId, { baseRev: revBefore, ops }));
      assert.equal(mcp.controlPlane.films.get(open.filmId).rev, revBefore, '拒答后 rev 必须保持 0 增长');
      return;
    }

    assert.fail(`Unhandled safety case kind: ${tc.kind}`);
  });
}
