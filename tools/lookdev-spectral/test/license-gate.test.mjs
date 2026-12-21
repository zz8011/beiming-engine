import test from 'node:test';
import assert from 'node:assert/strict';
import { auditRecord, auditRecords, FIELDS } from '../license-audit.mjs';
import { searchPbrIndex, validatePbrIndex } from '../pbr-index.mjs';
import { rec, tool } from './helpers.mjs';

test('正向：CC0 资产与 MIT/Apache/BSD 工具通过四栏审计', t => {
  const res = auditRecords([rec(), tool(), tool({ id: 'b', code_license: 'BSD-3-Clause', asset_or_weights_license: 'none' })]);
  t.diagnostic(`audited=${res.audited}`);
  assert.equal(res.passed, true);
  assert.equal(res.audited, 3);
});

test('负向 1：禁商用 / GPL 组件必红拦截', () => {
  for (const name of ['Ubisoft CHORD', 'Nvdiffrast', 'BlendLuxCore', 'IC-Light', 'SuperMat', 'MaterialAnything', 'Gatling']) {
    const reasons = auditRecord(tool({ id: 'x', name }));
    assert.ok(reasons.some(r => r.startsWith('blocklist:')), `${name} 应命中黑名单：${reasons}`);
  }
  assert.ok(auditRecord(tool({ code_license: 'GPL-3.0-only' })).length);
  assert.ok(auditRecord(tool({ code_license: 'AGPL-3.0' })).length);
  assert.ok(auditRecord(rec({ asset_or_weights_license: 'research-only' })).length);
  assert.ok(auditRecord(rec({ dep_model_licenses: ['CC0-1.0', 'Non-Commercial'] })).length);
  assert.equal(auditRecord(tool({ name: 'specific light' })).length, 0, '整词匹配：不误伤 specific light');
});

test('负向 2：四栏任一栏缺失 / null / 空串 / 未知必红拦截', () => {
  let n = 0;
  for (const f of FIELDS) for (const bad of [undefined, null, '', '  ', [], [''], 'unknown', 42]) {
    const r = { ...rec() };
    if (bad === undefined) delete r[f]; else r[f] = bad;
    assert.ok(auditRecord(r).some(x => x.startsWith(`${f}:`)), `${f}=${JSON.stringify(bad)} 应被拒`);
    n++;
  }
  assert.equal(n, 32);
  assert.deepEqual(auditRecord(null), ['record:not-an-object']);
});

test('负向：白名单外许可 / 地域限制 / 非 CC0 资产被拒', () => {
  assert.ok(auditRecord(rec({ asset_or_weights_license: 'CC-BY-4.0' })).length);
  assert.ok(auditRecord(rec({ asset_or_weights_license: 'MIT' })).length, 'PBR 资产必须 CC0-1.0');
  assert.ok(auditRecord(tool({ code_license: 'Proprietary' })).length);
  assert.ok(auditRecord(rec({ geo_restrictions: 'no-export-eu' })).length);
  assert.ok(auditRecord(rec({ kind: 'model' })).length);
});

test('负向 4：0 条记录判 FAIL', () => {
  const res = auditRecords([]);
  assert.equal(res.passed, false);
  assert.equal(auditRecords(undefined).passed, false);
});

const index = [
  rec({ id: 'rock-a', category: 'rock', meanColor: [0.4, 0.4, 0.4], hf: 0.7 }),
  rec({ id: 'rock-b', category: 'rock', meanColor: [0.2, 0.2, 0.2], hf: 0.3 }),
  rec({ id: 'wood-a', category: 'wood', meanColor: [0.5, 0.3, 0.1], hf: 0.5 }),
];

test('PBR 索引：确定性 Top-K、类别过滤、同分按 id', t => {
  const q = { category: 'rock', meanColor: [0.4, 0.4, 0.4], hf: 0.7 };
  const a = searchPbrIndex(index, q, 2), b = searchPbrIndex(index, q, 2);
  t.diagnostic(`candidates=${index.length} top=${a.map(x => x.id)}`);
  assert.deepEqual(a, b);
  assert.deepEqual(a.map(x => x.id), ['rock-a', 'rock-b']);
  assert.equal(searchPbrIndex(index, { hf: 0.5 }, 1)[0].id, 'wood-a');
  assert.equal(searchPbrIndex([{ ...index[0] }, { ...index[0], id: 'rock-0' }], {}, 2)[0].id, 'rock-0');
});

test('PBR 索引：一条违规整张拒收；非法查询拒绝', () => {
  const bad = [...index, rec({ id: 'evil', category: 'rock', meanColor: [0, 0, 0], hf: 0.1, code_license: 'GPL-3.0' })];
  assert.equal(validatePbrIndex(bad).passed, false);
  assert.throws(() => searchPbrIndex(bad, {}), /未通过/);
  assert.throws(() => searchPbrIndex([], {}), /未通过/);
  assert.throws(() => searchPbrIndex(index, {}, 0), /1\.\.50/);
  assert.throws(() => searchPbrIndex(index, { meanColor: [2, 0, 0] }), /meanColor/);
  assert.equal(validatePbrIndex([rec({ id: 'nodesc' })]).passed, false);
  assert.equal(validatePbrIndex([tool({ category: 'x', meanColor: [0, 0, 0], hf: 0 })]).passed, false);
});

test('负向：null / 数组 / 非对象 PBR 查询在解引用前被拒', () => {
  for (const q of [null, [], 'rock', 5]) assert.throws(() => searchPbrIndex(index, q), /query 必须是对象/, JSON.stringify(q));
  assert.equal(searchPbrIndex(index, undefined, 1).length, 1);
});

test('负向：工具的 code_license 不得是 CC0-1.0，PBR 资产仍可', () => {
  assert.ok(auditRecord(tool({ code_license: 'CC0-1.0' })).includes('code_license:not-allowlisted'));
  assert.equal(auditRecord(rec({ code_license: 'CC0-1.0' })).length, 0);
});

test('负向：非字符串 category 在过滤前被拒，null / undefined 视为不过滤', () => {
  for (const category of [5, {}, [], true, ['rock']]) assert.throws(() => searchPbrIndex(index, { category }), /category 必须是字符串/, JSON.stringify(category));
  assert.equal(searchPbrIndex(index, { category: null }, 10).length, 3);
  assert.equal(searchPbrIndex(index, { category: undefined }, 10).length, 3);
});
