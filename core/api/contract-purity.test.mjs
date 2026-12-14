// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  CONTRACT_VERBS,
  CONTRACT_VERB_NAMES,
  FORBIDDEN_APPROVAL_VERBS,
  HTTP_ONLY_ENDPOINTS,
  HTTP_ONLY_NAMES,
  RETIRED_ROUTES,
  RUN_ACTIONS,
  SAFETY_ANNOTATIONS,
  buildToolDefinitions,
  resolveRetiredRoute,
  untuple,
} from './contract.mjs';

const CONTRACT_PATH = fileURLToPath(new URL('./contract.mjs', import.meta.url));
const TRANSPORT_WORDS_RE = /\b(?:MCP|Claude|Cursor|stdio|HTTP Server)\b/i;

test('contract.mjs has zero side-effect imports and zero transport-bound wording in tool descriptions/schemas', () => {
  const source = fs.readFileSync(CONTRACT_PATH, 'utf8');
  assert.equal(/^\s*import\s/m.test(source), false, 'contract.mjs must have zero imports');
  assert.equal(/\bimport\s*\(/.test(source), false, 'contract.mjs must have zero dynamic imports');

  const tools = buildToolDefinitions();
  assert.equal(tools.length, 8);
  for (const tool of tools) {
    const serialized = JSON.stringify({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
    });
    assert.equal(TRANSPORT_WORDS_RE.test(serialized), false, `transport word leaked in tool ${tool.name}: ${serialized}`);
  }
  for (const ep of HTTP_ONLY_ENDPOINTS) {
    assert.equal(TRANSPORT_WORDS_RE.test(ep.description), false, `transport word leaked in endpoint ${ep.name}`);
  }
  for (const entry of Object.values(RETIRED_ROUTES)) {
    assert.equal(TRANSPORT_WORDS_RE.test(entry.migrationHint), false, `transport word leaked in retired hint ${entry.legacyName}`);
  }
});

test('contract defines exact 8 orthogonal verbs, 4 HTTP-Only endpoints, and permanently excludes approvals', () => {
  assert.deepEqual(CONTRACT_VERB_NAMES, ['capabilities', 'index', 'compile', 'probe', 'run', 'inspect', 'diff', 'job']);
  assert.deepEqual(HTTP_ONLY_NAMES, ['film-events', 'film-approval', 'film-artifacts', 'workbench-ui']);

  for (const ep of HTTP_ONLY_ENDPOINTS) {
    assert.equal(ep.mcp, false);
  }
  const approval = HTTP_ONLY_ENDPOINTS.find((e) => e.name === 'film-approval');
  assert.equal(approval.humanOnly, true);
  assert.equal(approval.method, 'POST');
  assert.equal(approval.path, '/v1/films/:id/approvals/:aid');

  // 永久排除任何审批动作进入 RUN_ACTIONS 或工具清单
  for (const forbidden of FORBIDDEN_APPROVAL_VERBS) {
    assert.equal(RUN_ACTIONS.includes(forbidden), false);
    assert.equal(CONTRACT_VERB_NAMES.includes(forbidden), false);
  }
  assert.deepEqual(RUN_ACTIONS, ['render', 'verify', 'deliver', 'review', 'delegate', 'fabricate', 'audio-resolve', 'harvest']);

  // 全部 4 档安全注解齐全且结构合法
  assert.deepEqual(Object.keys(SAFETY_ANNOTATIONS).sort(), ['ADDITIVE', 'DESTRUCTIVE', 'READ_ONLY', 'READ_ONLY_OPEN_WORLD']);
  for (const verb of CONTRACT_VERBS) {
    assert.ok(verb.safety && typeof verb.safety.readOnlyHint === 'boolean');
    assert.equal(typeof verb.safety.destructiveHint, 'boolean');
    assert.equal(typeof verb.safety.idempotentHint, 'boolean');
    assert.equal(typeof verb.safety.openWorldHint, 'boolean');
  }
});

test('RETIRED_ROUTES covers all 32 legacy verbs, never enters buildToolDefinitions, and intercepts paint-approve with AUTH_SPEND_APPROVAL_REQUIRED', () => {
  const retiredKeys = Object.keys(RETIRED_ROUTES);
  assert.equal(retiredKeys.length, 32);

  const tools = buildToolDefinitions();
  const toolNames = new Set(tools.map((t) => t.name));
  for (const key of retiredKeys) {
    assert.equal(toolNames.has(key), false, `retired route ${key} leaked into tool list`);
  }
  for (const ep of HTTP_ONLY_NAMES) {
    assert.equal(toolNames.has(ep), false, `HTTP-only endpoint ${ep} leaked into tool list`);
  }

  const paintApprove = resolveRetiredRoute('paint-approve');
  assert.equal(paintApprove?.forbiddenApproval, true);
  assert.equal(paintApprove?.code, 'AUTH_SPEND_APPROVAL_REQUIRED');
  assert.equal(resolveRetiredRoute('film_paint_approve')?.code, 'AUTH_SPEND_APPROVAL_REQUIRED');
  assert.equal(resolveRetiredRoute('film-approval')?.code, 'AUTH_SPEND_APPROVAL_REQUIRED');

  const retiredSearch = resolveRetiredRoute('cards-search');
  assert.equal(retiredSearch?.retired, true);
  assert.equal(retiredSearch?.targetVerb, 'index');
  assert.equal(resolveRetiredRoute('forma_eval')?.targetVerb, 'packages/forma');
  assert.equal(resolveRetiredRoute('film_job_status')?.targetVerb, 'beiming film job-status');
  assert.equal(resolveRetiredRoute('compile'), null);
});

test('resolveRetiredRoute fail-closes approval verbs across case, separator, and whitespace variants', () => {
  const variants = [
    'PAINT-APPROVE',
    'Film-Approval',
    'Film_Approval',
    'APPROVE-SPEND',
    'Approve_Spend',
    '  PAINT_APPROVE  ',
    'SPEND_APPROVE',
    'Film_Paint_Approve',
  ];
  for (const variant of variants) {
    const resolved = resolveRetiredRoute(variant);
    assert.equal(resolved?.forbiddenApproval, true, `variant ${JSON.stringify(variant)} must be intercepted`);
    assert.equal(resolved?.code, 'AUTH_SPEND_APPROVAL_REQUIRED', `variant ${JSON.stringify(variant)} must fail closed`);
  }
});

test('untuple normalizes homogeneous and heterogeneous prefixItems without mutating input', () => {
  const input = {
    type: 'object',
    properties: {
      size: {
        type: 'array',
        prefixItems: [{ type: 'integer', minimum: 2 }, { type: 'integer', minimum: 2 }],
      },
      pair: {
        type: 'array',
        prefixItems: [{ type: 'string' }, { type: 'number' }],
      },
    },
  };
  const snap = JSON.stringify(input);
  const normalized = untuple(input);
  assert.equal(JSON.stringify(input), snap);
  assert.equal(Object.hasOwn(normalized.properties.size, 'prefixItems'), false);
  assert.deepEqual(normalized.properties.size, {
    type: 'array',
    items: { type: 'integer', minimum: 2 },
    minItems: 2,
    maxItems: 2,
  });
  assert.deepEqual(normalized.properties.pair, {
    type: 'array',
    items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
    minItems: 2,
    maxItems: 2,
  });

  // buildToolDefinitions 产物中不应残留任何 prefixItems
  assert.equal(JSON.stringify(buildToolDefinitions()).includes('prefixItems'), false);
});

test('EXP-PR55-R2-P2-1: resolveRetiredRoute 对 constructor/__proto__/prototype 原型安全查表返回 null', () => {
  for (const evil of ['constructor', '__proto__', 'prototype', 'toString', ' Constructor ']) {
    assert.equal(resolveRetiredRoute(evil), null, `${JSON.stringify(evil)} 不得经原型链命中退役表`);
  }
  assert.equal(Object.hasOwn(RETIRED_ROUTES, 'constructor'), false);
  assert.equal(Object.hasOwn(RETIRED_ROUTES, '__proto__'), false);
  // 合法退役名不受影响
  assert.equal(resolveRetiredRoute('forma_eval')?.targetVerb, 'packages/forma');
});
