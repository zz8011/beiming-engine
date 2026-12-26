// 北冥公仓 · 桥接参数显式字段契约（blender.mjs）与 `--fields` 静态字段消费检查（bob P0-5b）：
//   1) assertBridgeFields / assertOptionalBridgeFields：未知字段与缺失必填字段 Fail-Closed 抛 BridgeFieldError（UNKNOWN_FIELD），报错列出未知键与合法键清单；
//   2) blender-worker.mjs 实跑：open / render / query 入口遇到未知魔法字段直接回 UNKNOWN_FIELD（不静默回落到默认值）；
//   3) tools/blender-farm/fields-consumption-check.mjs：真实仓库 CONSUMED/TOTAL 分母非 0 且全消费；必红负测——注入 1 个未消费字段退出 4，0 样本退出 4。
// 纯 Node，无 Blender / GPU / FFmpeg 依赖；临时目录用 fsRetryRm 清理（core.timing-fs-hygiene）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import {
  BRIDGE_SURFACES, BRIDGE_PASSTHROUGH_FIELDS, BridgeFieldError, assertBridgeFields, assertOptionalBridgeFields, consumedBridgeFields,
} from '../../core/backends/blender.mjs';
import { checkFieldsConsumption, DEFAULT_CONTRACT } from '../../tools/blender-farm/fields-consumption-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHECKER = path.join(ROOT, 'tools/blender-farm/fields-consumption-check.mjs');
const WORKER = path.join(ROOT, 'core/backends/blender-worker.mjs');
const tmpDir = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-fields-')); t.after(async () => { await fsRetryRm(d, { recursive: true, force: true }); }); return d; };

test('assertBridgeFields：未知字段必抛 UNKNOWN_FIELD 并列出未知键与合法键；缺失必填同样拒收；合法对象原样返回', () => {
  const shot = { entry: '/srv/shot.py', output: { size: [4, 4], fps: '24/1' }, frames: 4 };
  assert.equal(assertBridgeFields(shot, 'open.shot', { path: '/open/shot' }), shot);
  assert.throws(() => assertBridgeFields({ ...shot, sample: 16 }, 'open.shot', { path: '/open/shot' }), e => {
    assert.ok(e instanceof BridgeFieldError);
    assert.equal(e.code, 'UNKNOWN_FIELD');
    assert.equal(e.name, 'BridgeFieldError');
    assert.deepEqual(e.unknown, ['sample']);
    assert.equal(e.surface, 'open.shot');
    assert.equal(e.path, '/open/shot');
    assert.match(e.message, /未知字段 sample/);
    assert.match(e.message, /合法字段：/);
    assert.ok(e.message.includes('samples'), '合法键清单里应提示正确拼写 samples');
    return true;
  });
  assert.throws(() => assertBridgeFields({ bogus: 1 }, 'render.opts', { path: '/render/opts' }), e => e.unknown.join() === 'bogus');
  assert.throws(() => assertBridgeFields(null, 'open.shot', { required: ['entry'] }), e => e.code === 'UNKNOWN_FIELD' && e.missing.join() === 'entry');
  assert.throws(() => assertBridgeFields({}, 'open.shot', { required: ['entry', 'module'] }), e => e.missing.join() === 'entry,module');
  assert.throws(() => assertBridgeFields({}, 'nope'), e => /未声明的 surface/.test(e.message));
  assert.equal(assertOptionalBridgeFields(undefined, 'shutter'), undefined);
  assert.deepEqual(assertOptionalBridgeFields({ angleDeg: 180, samples: 8 }, 'shutter'), { angleDeg: 180, samples: 8 });
  assert.throws(() => assertOptionalBridgeFields({ angleDeg: 180, bad: 1 }, 'shutter'), e => e.unknown.join() === 'bad');
});

test('桥接字段声明 SSOT：consumedBridgeFields 不含 pass-through 字段；每个 surface 都是非空声明', () => {
  for (const s of Object.keys(BRIDGE_SURFACES)) {
    assert.ok(Array.isArray(BRIDGE_SURFACES[s]) && BRIDGE_SURFACES[s].length > 0, `surface ${s} 字段为空`);
    const consumed = consumedBridgeFields(s);
    const pass = new Set(BRIDGE_PASSTHROUGH_FIELDS[s] ?? []);
    assert.ok(consumed.length > 0, `surface ${s} 去掉 pass-through 后没有可检查字段`);
    for (const f of consumed) assert.equal(pass.has(f), false);
    for (const f of pass) assert.ok(BRIDGE_SURFACES[s].includes(f), `pass-through 字段 ${f} 必须在 ${s} 白名单里`);
  }
  assert.ok(consumedBridgeFields('open.shot').includes('samples'));
  assert.equal(consumedBridgeFields('open.shot').includes('canonicalBackend'), false);
});

test('blender-worker 实跑：open / render / query 入口的未知魔法字段 Fail-Closed 回 UNKNOWN_FIELD（自引导列出合法键）', async t => {
  const dir = tmpDir(t);
  const pyWorker = path.join(dir, 'worker.py');
  fs.writeFileSync(pyWorker, '# stub\n');
  const child = spawn(process.execPath, [WORKER, '--blender-bin', process.execPath, '--python-worker', pyWorker], { stdio: ['pipe', 'pipe', 'pipe'] });
  const replies = [], waiters = new Map();
  let buf = '';
  const deliver = r => { const w = waiters.get(r.id); if (w) { waiters.delete(r.id); w(r); } else replies.push(r); };
  child.stdout.on('data', c => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) deliver(JSON.parse(line)); } });
  const send = msg => child.stdin.write(`${JSON.stringify(msg)}\n`);
  // 等 worker 回包靠 stdout 事件（确定性信号，不轮询定时器）
  const waitFor = id => {
    const hit = replies.find(x => x.id === id);
    return hit ? Promise.resolve(hit) : new Promise(res => waiters.set(id, res));
  };
  t.after(() => { try { child.stdin.end(); } catch { /* 忽略 */ } try { child.kill(); } catch { /* 忽略 */ } });

  send({ id: 1, op: 'open', params: { shot: { entry: '/srv/shot.py', sample: 32 } } });
  const r1 = await waitFor(1);
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 'UNKNOWN_FIELD');
  assert.match(r1.error.message, /未知字段 sample/);
  assert.match(r1.error.message, /合法字段：/);
  assert.ok(r1.error.message.includes('samples'));

  send({ id: 2, op: 'open', params: { shot: { entry: '/srv/shot.py' }, magicTopLevel: true } });
  const r2 = await waitFor(2);
  assert.equal(r2.ok, false); assert.equal(r2.error.code, 'UNKNOWN_FIELD'); assert.match(r2.error.message, /magicTopLevel/);

  send({ id: 3, op: 'open', params: { shot: { entry: '/srv/shot.py', shutter: { angleDeg: 180, samples: 8, bogus: 1 } } } });
  const r3 = await waitFor(3);
  assert.equal(r3.ok, false); assert.equal(r3.error.code, 'UNKNOWN_FIELD'); assert.match(r3.error.message, /bogus/);

  send({ id: 4, op: 'render', params: { frame: 0, opts: { samples: 8, sampl: 8 } } });
  const r4 = await waitFor(4);
  assert.equal(r4.ok, false); assert.equal(r4.error.code, 'UNKNOWN_FIELD'); assert.match(r4.error.message, /sampl/);

  send({ id: 5, op: 'query', params: { frame: 0, bogusQueryOpt: 1 } });
  const r5 = await waitFor(5);
  assert.equal(r5.ok, false); assert.equal(r5.error.code, 'UNKNOWN_FIELD'); assert.match(r5.error.message, /bogusQueryOpt/);

  // 合法字段照常通过字段校验（没有打开会话才回 ENV_BACKEND_UNAVAILABLE，而不是 UNKNOWN_FIELD）
  send({ id: 6, op: 'probe', params: { frame: 0, plan: { kind: 'anchor', of: ['hero'] } } });
  const r6 = await waitFor(6);
  assert.equal(r6.ok, false); assert.equal(r6.error.code, 'ENV_BACKEND_UNAVAILABLE');
});

test('--fields 静态消费检查：真实仓库 CONSUMED/TOTAL 全消费且分母非 0（含 FilmIR 与桥接契约）', async () => {
  const r = await checkFieldsConsumption({ root: ROOT });
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.equal(r.exitCode, 0);
  assert.equal(r.consumed, r.total);
  assert.ok(r.total >= 60, `字段分母应覆盖 FilmIR + 桥接契约：${r.total}`);
  assert.equal(r.pct, 100);
  const ids = r.groups.map(g => g.id);
  for (const id of ['film-ir.shot', 'bridge.open.shot', 'bridge.render.opts', 'bridge.shutter']) assert.ok(ids.includes(id), `缺分组 ${id}`);
  const shot = r.groups.find(g => g.id === 'bridge.open.shot');
  assert.equal(shot.total, consumedBridgeFields('open.shot').length);
  assert.equal(shot.passthrough.length, BRIDGE_PASSTHROUGH_FIELDS['open.shot'].length);
  const cli = spawnSync(process.execPath, [CHECKER, '--fields', '--json'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const out = JSON.parse(cli.stdout);
  assert.equal(out.consumed, out.total);
  assert.match(spawnSync(process.execPath, [CHECKER], { encoding: 'utf8' }).stdout, new RegExp(`CONSUMED ${r.consumed}/${r.total}`));
});

test('--fields 必红负测：注入 1 个未消费字段退出 4（列出字段与消费者）；0 样本判 FAIL；坏契约退出 2', async t => {
  const dir = tmpDir(t);
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, DEFAULT_CONTRACT), 'utf8'));
  const injected = path.join(dir, 'injected.json');
  const g = base.groups.find(x => x.id === 'bridge.render.opts');
  g.fields = ['totallyUnconsumedMagicField'];
  // 同时保留一个 sub-surface？用 film-ir.shot 分组注入最直观：追加一个没有任何引用的魔法字段
  const injected2 = path.join(dir, 'injected2.json');
  const doc2 = JSON.parse(JSON.stringify(base));
  doc2.groups = [{ id: 'inject.test', fields: ['totallyUnconsumedMagicField'], declaredIn: 'core/backends/blender.mjs', consumers: ['core/backends/blender-worker.mjs'] }];
  fs.writeFileSync(injected2, JSON.stringify(doc2));

  let r = await checkFieldsConsumption({ root: ROOT, contractPath: injected2 });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 4);
  assert.equal(r.code, 'fields.unconsumed');
  assert.equal(r.consumed, 0);
  assert.equal(r.total, 1);
  assert.equal(r.groups[0].unconsumed.join(), 'totallyUnconsumedMagicField');
  assert.match(r.findings[0].message, /totallyUnconsumedMagicField/);
  assert.match(r.findings[0].message, /没有真实引用/);
  let cli = spawnSync(process.execPath, [CHECKER, '--fields', injected2, '--json'], { encoding: 'utf8' });
  assert.equal(cli.status, 4, `注入未消费字段必须退出 4：${cli.stdout}`);
  assert.equal(JSON.parse(cli.stdout).code, 'fields.unconsumed');

  // 在真实契约里追加 1 个未消费字段（其余分组照旧全消费）→ 仍必须退出 4
  fs.writeFileSync(injected, JSON.stringify(base));
  const realInjected = JSON.parse(JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, DEFAULT_CONTRACT), 'utf8'))));
  realInjected.groups.find(x => x.id === 'film-ir.shot').fields.push('injectedPhantomField');
  const injected3 = path.join(dir, 'injected3.json');
  fs.writeFileSync(injected3, JSON.stringify(realInjected));
  r = await checkFieldsConsumption({ root: ROOT, contractPath: injected3 });
  assert.equal(r.ok, false); assert.equal(r.exitCode, 4); assert.equal(r.total, (await checkFieldsConsumption({ root: ROOT })).total + 1);

  // 0 样本：分组字段为空且没有 surfaces → 判 FAIL（不能空跑通过）
  const empty = path.join(dir, 'empty.json');
  fs.writeFileSync(empty, JSON.stringify({ schemaVersion: 1, groups: [{ id: 'zero', fields: [], consumers: [] }] }));
  r = await checkFieldsConsumption({ root: ROOT, contractPath: empty });
  assert.equal(r.ok, false); assert.equal(r.exitCode, 4); assert.equal(r.code, 'fields.no-samples'); assert.equal(r.total, 0);
  cli = spawnSync(process.execPath, [CHECKER, '--fields', empty, '--json'], { encoding: 'utf8' });
  assert.equal(cli.status, 4);
  assert.equal(JSON.parse(cli.stdout).code, 'fields.no-samples');

  // 消费者文件不存在：报错退出 4
  const missing = path.join(dir, 'missing-consumer.json');
  fs.writeFileSync(missing, JSON.stringify({ schemaVersion: 1, groups: [{ id: 'm', fields: ['x'], consumers: ['no/such/file.mjs'] }] }));
  r = await checkFieldsConsumption({ root: ROOT, contractPath: missing });
  assert.equal(r.ok, false); assert.ok(r.findings.some(f => f.code === 'fields.missing-consumer'));

  // 坏 JSON / 坏 schema / 未知选项退出 2
  const bad = path.join(dir, 'bad.json'); fs.writeFileSync(bad, '{oops');
  assert.equal(spawnSync(process.execPath, [CHECKER, '--fields', bad], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync(process.execPath, [CHECKER, '--nope'], { encoding: 'utf8' }).status, 2);
});

// ── Codex 08a77f28 清零回归：Fix 4 字段消费检查先剥 JS/TS 注释（字符串 / 模板 / URL / 正则里的 //、/* 不误杀）──

test('Fix 4 · --fields 字段消费检查剔除注释干扰：仅在 // 或 /* */ 注释里出现的字段不算消费（必红），真实代码引用仍通过', async t => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, 'core/backends'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'core/backends/blender.mjs'), 'export const BRIDGE_PASSTHROUGH_FIELDS = Object.freeze({});\nexport const consumedBridgeFields = () => [];\n');
  const contract = path.join(dir, 'contract.json');
  const writeContract = fields => fs.writeFileSync(contract, JSON.stringify({ schemaVersion: 1, groups: [{ id: 'comment.test', fields, consumers: ['src/consumer.mjs'] }] }));
  const consumer = path.join(dir, 'src/consumer.mjs');

  // 负样本：字段只出现在 // 行注释与 /* */ 块注释里（含旧 API 文档式注释）→ consumed 必须为 0、ok:false
  fs.writeFileSync(consumer, [
    '// Old API documentation: request.realField',
    '/* realField was consumed here before the refactor */',
    '/*',
    ' * unusedField: request.unusedField',
    ' */',
    'export const untouched = 1;',
  ].join('\n'));
  writeContract(['realField', 'unusedField']);
  let r = await checkFieldsConsumption({ root: dir, contractPath: contract });
  assert.equal(r.ok, false, '只在注释里引用字段不能判通过（旧实现会误判 consumed）');
  assert.equal(r.exitCode, 4);
  assert.equal(r.code, 'fields.unconsumed');
  assert.equal(r.consumed, 0); assert.equal(r.total, 2);
  assert.deepEqual(r.groups[0].unconsumed, ['realField', 'unusedField']);
  // 行尾注释同样不算：code /* comment */ 与 x = 1; // request.realField
  fs.writeFileSync(consumer, 'const x = 1; // request.realField\nconst y = 2; /* request.unusedField */\n');
  r = await checkFieldsConsumption({ root: dir, contractPath: contract });
  assert.equal(r.ok, false); assert.equal(r.consumed, 0);

  // 正样本：真实可执行代码引用（属性访问 / 对象键 / 字符串键）仍计入消费；注释里的另一字段不计
  fs.writeFileSync(consumer, '// request.unusedField only in comment\nexport const v = request.realField;\n');
  writeContract(['realField', 'unusedField']);
  r = await checkFieldsConsumption({ root: dir, contractPath: contract });
  assert.equal(r.ok, false); assert.equal(r.consumed, 1); assert.equal(r.total, 2);
  assert.deepEqual(r.groups[0].unconsumed, ['unusedField']);
  assert.equal(r.findings[0].field, 'unusedField');
  writeContract(['realField']);
  r = await checkFieldsConsumption({ root: dir, contractPath: contract });
  assert.equal(r.ok, true); assert.equal(r.consumed, 1); assert.equal(r.total, 1);

  // 字符串 / 模板 / URL / 正则里的 // 与 /* 不被当注释吞掉后续真实引用（避免误杀）
  fs.writeFileSync(consumer, [
    'const url = "https://example.com/a//b";',
    "const tpl = `/* not a comment */ // still template`;",
    'const re = /[//]\\/\\*realField/;',
    'export const ok = request.realField;',
    "const keyed = { 'realField': 1, unusedField: 2 };",
  ].join('\n'));
  writeContract(['realField']);
  r = await checkFieldsConsumption({ root: dir, contractPath: contract });
  assert.equal(r.ok, true, JSON.stringify(r.findings)); assert.equal(r.consumed, 1);
  // 字符串字面量里的字段名算真实键（对象键 / 字符串键形态）；但较长 URL 里的普通子串不算
  fs.writeFileSync(consumer, "const s = 'https://example.com/unusedField';\nconst o = { 'realField': 1 };\n");
  writeContract(['realField', 'unusedField']);
  r = await checkFieldsConsumption({ root: dir, contractPath: contract });
  assert.equal(r.ok, false); assert.equal(r.consumed, 1); assert.deepEqual(r.groups[0].unconsumed, ['unusedField']);
});
