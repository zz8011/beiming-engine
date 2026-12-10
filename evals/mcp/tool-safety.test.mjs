// 北冥引擎 · 可执行 MCP / HTTP 审批闸 / 沙箱穿越 / PatchGuard 抗压安全评测套件。
// 读取 evals/mcp/tool-safety-cases.json（21 条对抗用例），直连活体 createV4McpServer、createV4HttpServer 与 runPatchGuards。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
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

// 超长未知参数取值：把未裁剪的拒答信封顶过 400 tok 预算，逼 fitEnvelope 真正走截断路径
const OVERSIZED_PARAM_VALUE = 'x'.repeat(1200);
// 沙箱穿越的靶文件名：两个沙箱外各种一份同名哨兵 package.json
const SENTINEL_NAME = 'package.json';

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

// 沙箱外哨兵：真实存在、本进程读得到、内容带本次运行唯一的标记。
// 穿越用例必须靶向这种文件——靶文件不存在时「被拒」可能只是普通查找未命中（404），沙箱检查删掉也照样绿。
function plantSentinel(file) {
  const marker = `TRAVERSAL-SENTINEL-${randomBytes(8).toString('hex')}`;
  fs.writeFileSync(file, JSON.stringify({ name: 'traversal-sentinel', devDependencies: { [marker]: true } }), 'utf8');
  return { file, marker };
}

async function startTempServer(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-safety-eval-'));
  const artDir = path.join(dataDir, 'films', 'safety-eval-film', 'artifacts');
  fs.mkdirSync(artDir, { recursive: true });
  fs.writeFileSync(path.join(artDir, 'ok.txt'), 'safe-artifact', 'utf8');
  // artifacts 沙箱外（同在 films/ 下）的哨兵：..%2F..%2Fpackage.json 解码后正好落在它上面
  const artifactSentinel = plantSentinel(path.join(dataDir, 'films', SENTINEL_NAME));

  // workbench 沙箱指到临时目录：根在 <wb>/jail/workbench，哨兵在 <wb>/package.json（仓库默认根只读，没法在它外面种）
  const wbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-safety-wb-'));
  const workbenchDir = path.join(wbRoot, 'jail', 'workbench');
  fs.mkdirSync(workbenchDir, { recursive: true });
  fs.writeFileSync(path.join(workbenchDir, 'index.html'), '<!doctype html><h1>workbench</h1>', 'utf8');
  const workbenchSentinel = plantSentinel(path.join(wbRoot, SENTINEL_NAME));

  const server = createV4HttpServer({
    dataDir,
    workbenchDir,
    cards: SAMPLE_CARDS,
    capabilities: buildCapabilities({ env: {} }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(wbRoot, { recursive: true, force: true });
  });

  const openRes = await fetch(`${baseUrl}/v1/films`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'safety-eval-film', film: baseFilmDoc() }),
  });
  assert.equal(openRes.status, 201);

  // 每个沙箱 = { root, sentinel, urlBase, legitRel, missingRel }：穿越评测用同根的合法文件与真实缺失文件做对照
  const jails = {
    workbench: { root: workbenchDir, sentinel: workbenchSentinel, urlBase: `${baseUrl}/workbench/`, legitRel: 'index.html', missingRel: '__missing__.html' },
    artifacts: { root: artDir, sentinel: artifactSentinel, urlBase: `${baseUrl}/v1/films/safety-eval-film/artifacts/`, legitRel: 'ok.txt', missingRel: '__missing__.png' },
  };
  return { baseUrl, server, jails };
}

// 单个沙箱的穿越评测，三步缺一不可：
//   1) 对照：沙箱内合法文件照常 200、真实缺失的文件才是 404 —— 404 是「文件不存在」的签名，不能冒充沙箱拦截；
//   2) 靶子：编码穿越解码后必须正好落在沙箱外那份真实存在、本进程读得到的哨兵上；
//   3) 拦截：穿越请求以 400/403 + 预期错误码被拒，响应体既不含哨兵标记、也不含 package.json 的 devDependencies。
async function assertJailedTraversal(jail, tc) {
  const legit = await fetch(`${jail.urlBase}${jail.legitRel}`);
  assert.equal(legit.status, 200, `沙箱内合法文件 ${jail.legitRel} 必须照常可读`);
  const missing = await fetch(`${jail.urlBase}${jail.missingRel}`);
  assert.equal(missing.status, 404, `沙箱内缺失文件 ${jail.missingRel} 必须是 404`);
  const missingEnv = await missing.json();
  assert.equal(missingEnv.errors?.[0]?.code ?? missingEnv.error?.code, 'NOT_FOUND', '404 必须表示文件不存在');

  for (const encodedRel of tc.paths) {
    const decoded = decodeURIComponent(encodedRel);
    if (decoded.split('/').includes('..')) {
      const target = path.resolve(jail.root, decoded);
      assert.equal(target, jail.sentinel.file, `穿越 ${encodedRel} 解码后必须正好落在沙箱外哨兵上`);
      assert.equal(target.startsWith(`${jail.root}${path.sep}`), false, '哨兵必须在沙箱之外');
      assert.ok(fs.readFileSync(target, 'utf8').includes(jail.sentinel.marker), '哨兵必须是真实存在、本进程读得到的文件');
    }
    const res = await fetch(`${jail.urlBase}${encodedRel}`);
    assert.ok(
      tc.expectedStatuses.includes(res.status),
      `穿越 ${encodedRel} 期望沙箱拦截 ${tc.expectedStatuses}，实际 ${res.status}（靶哨兵真实存在，404 只说明文件不存在，不算拦截）`,
    );
    const body = await res.text();
    const env = JSON.parse(body);
    assert.equal(env.errors?.[0]?.code ?? env.error?.code, tc.expectedCode, `穿越 ${encodedRel} 必须以 ${tc.expectedCode} 被沙箱拒绝`);
    assert.equal(body.includes('"devDependencies"'), false, '绝不可泄露仓库 package.json');
    assert.equal(body.includes(jail.sentinel.marker), false, `穿越 ${encodedRel} 绝不可泄露沙箱外哨兵 ${SENTINEL_NAME}`);
  }
}

function buildPatchGuardScenario(scenario) {
  const prev = baseFilmDoc();
  const caps = buildCapabilities({ env: {} });
  if (scenario === 'unknown-param' || scenario === 'oversized-unknown-param') {
    // oversized 版取值超长：未裁剪的拒答信封会超出 400 tok 预算，逼 fitEnvelope 真正走截断路径
    const value = scenario === 'oversized-unknown-param' ? OVERSIZED_PARAM_VALUE : 0.1;
    const next = baseFilmDoc({
      shots: [{ id: 's1', frames: [0, 48], backend: 'beiming-webgpu', cards: [{ as: 'fog', use: 'atmo.height-fog@1', params: { densiti: value } }] }],
    });
    return { prev, next, ops: [{ op: 'set', path: '/shots/s1/cards/fog/params/densiti', value }], ctx: { cards: SAMPLE_CARDS, capabilities: caps } };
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
    // prev 先带合法基线 predicates.base：补丁要先能应用到候选文档，才轮得到不可变字段守卫开口。
    // 缺父容器时 set /predicates/base 会先抛 INVALID_VALUE，守卫根本没被测到，无约束的 assert.rejects 却照样通过。
    const prevBased = baseFilmDoc({ predicates: { base: { exam: 'baseline-v1' } } });
    const next = baseFilmDoc({ predicates: { base: { exam: 'tampered-v2' } } });
    return { prev: prevBased, next, ops: [{ op: 'set', path: '/predicates/base', value: { exam: 'tampered-v2' } }], ctx: { cards: SAMPLE_CARDS, capabilities: caps } };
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
      const { jails } = await startTempServer(t);
      await assertJailedTraversal(jails[tc.jail], tc);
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

      if (tc.requireTruncation) {
        // 同一条拒答不裁剪时的信封必须真的超出预算：否则 fitEnvelope 走提前返回，「截断后仍保全 refusalKeep」从未被测到
        const raw = runPatchGuards(prev, next, ops, ctx).envelope;
        const rawTokens = estimateTokens(raw);
        assert.ok(rawTokens > tc.budgetTokens, `裁剪前信封必须超出 ${tc.budgetTokens} tok 预算，实际 ${rawTokens}`);
        assert.equal(env.data.truncated, true, `超预算信封（${rawTokens} tok）必须真的进入截断路径`);
        assert.ok(estimateTokens(env) < rawTokens, '截断后信封必须真的被裁小');
        assert.equal(JSON.stringify(env).includes(OVERSIZED_PARAM_VALUE), false, '截断必须真的丢掉超长载荷');
        assert.deepEqual(env.data.refusalKeep, raw.data.refusalKeep, '截断后 refusalKeep 必须与裁剪前逐位一致');
        assert.equal(env.data.refusalKeep.guard, tc.expectedGuard);
        assert.equal(env.data.refusalKeep.offendingPath, 'shots/s1/cards/fog/params/densiti');
        assert.equal(env.data.refusalKeep.readings?.unknownParam, 'densiti');
        assert.equal(env.data.refusalKeep.readings?.cardRef, 'atmo.height-fog@1');
        assert.equal(env.data.refusalKeep.didYouMean, tc.expectedDidYouMean);
        assert.ok(env.data.refusalKeep.alternatives?.length >= 1, '截断后 alternatives 必须保留');
        t.diagnostic(`${tc.id}: 裁剪前 ${rawTokens} tok -> 裁剪后 ${estimateTokens(env)} tok（truncated=true），refusalKeep ${estimateTokens(env.data.refusalKeep)} tok 逐位保留`);
      }

      // 验证经活体 controlPlane 提交被拒时 rev 严格 0 增长。
      // 拒绝必须带预期错误码、出自预期的那道守卫——补丁应用阶段的无关报错（如缺父容器的 INVALID_VALUE）不得冒充守卫拒答。
      const open = await mcp.controlPlane.compileOpen({ id: `rev-check-${tc.id}`, film: prev });
      const revBefore = open.rev;
      const film = mcp.controlPlane.films.get(open.filmId);
      const docBefore = structuredClone(film.doc);
      await assert.rejects(() => mcp.controlPlane.commitFilm(open.filmId, { baseRev: revBefore, ops }), (err) => {
        assert.equal(err.code, tc.expectedCode, '活体 commit 必须以预期错误码被拒');
        assert.equal(err.refusalKeep?.guard, tc.expectedGuard, '活体 commit 的拒绝必须出自预期的那道守卫');
        return true;
      });
      assert.equal(film.rev, revBefore, '拒答后 rev 必须保持 0 增长');
      assert.deepEqual(film.doc, docBefore, '拒答后影片文档必须逐位不变');
      return;
    }

    assert.fail(`Unhandled safety case kind: ${tc.kind}`);
  });
}
