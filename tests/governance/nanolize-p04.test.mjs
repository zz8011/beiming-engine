// nanolize P0-4 治理测试（clean-room）：
//   ① 架构防腐边界静检：反向越界依赖 / 同级越界 / 越出 DAG / 动态绕过 / 环依赖 必红，修复后转绿；
//   ② 死导出 / 孤儿模块 / 循环依赖必红，修复后转绿（含只减不增基线）；
//   ③ 核心目录 Token/LOC 棘轮：超线、新增未登记核心文件、收缩未下调基线必红，恢复后转绿；
//   ④ Tripwire 双哨兵：缺失关键规则 / 假绿空壳 / 0 样本触发确定性哨兵；种子可复现金丝雀哨兵能击杀空壳检查器；
//   ⑤ item:2305 fail-closed 负测：符号链接逃逸/悬空/循环、不可读文件/目录、语法错误、缺目录、0 样本、损坏/重复键基线。
// 运行：node --test tests/governance/nanolize-p04.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import { fsRetryRmSync } from '../../core/foundation/atomic-fs.mjs';
import { collectFiles, isNodeBuiltin } from '../../tools/repo-check/rules/nanolize/_lib.mjs';
import archRule, { analyzeArchBoundary, loadCreateRequireAllowlist, PROTECTED_ROOTS, RULE_ID as ARCH_ID } from '../../tools/repo-check/rules/nanolize/arch-boundary.mjs';
import deadRule, { analyzeDeadCode, parseBaseline as parseDeadBaseline, RULE_ID as DEAD_ID, BASELINE_FILE as DEAD_BASELINE } from '../../tools/repo-check/rules/nanolize/dead-code.mjs';
import ratchetRule, { analyzeRatchet, parseBaseline as parseRatchetBaseline, measureFiles, RULE_ID as RATCHET_ID, BASELINE_FILE as RATCHET_BASELINE } from '../../tools/repo-check/rules/nanolize/token-ratchet.mjs';
import { integritySentinel, canarySentinel, DEFAULT_SEED, ENV_SEED } from '../../tools/repo-check/rules/nanolize/tripwire.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHECK = path.join(ROOT, 'tools/repo-check.mjs');
const removeTempDir = (dir) => fsRetryRmSync(dir, { recursive: true, force: true, sleepSync: () => {} });
const canTestPosixPerms = process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0);
const DEAD_BASE_EMPTY = `${JSON.stringify({ schemaVersion: 1, rule: DEAD_ID, deadExports: {}, orphans: [] }, null, 2)}\n`;
const covered = new Map();
const recordSamples = (group, n) => { assert.ok(n > 0, `${group} 样本数必须 > 0（防空真）`); covered.set(group, n); console.log(`[sample-count] ${group}=${n}`); };

function makeRepo(files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-nano-')));
  for (const [rel, body] of Object.entries(files)) {
    if (body == null) continue;
    const target = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  return { root, write(rel, body) { const f = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); }, remove(rel) { const f = path.join(root, ...rel.split('/')); removeTempDir(f); }, cleanup: () => removeTempDir(root) };
}

function writeRatchetBaseline(root) {
  const { files, findings } = collectFiles(root, PROTECTED_ROOTS);
  assert.deepEqual(findings.filter((f) => !f.info), [], '生成基线前受保护目录不应有 I/O 错误');
  const scoped = files.filter((f) => !/\.test\./.test(f.rel) && !/__bench__/.test(f.rel));
  const measured = measureFiles(scoped, acorn);
  assert.equal(measured.ok, true);
  const doc = { schemaVersion: 1, rule: RATCHET_ID, files: measured.files };
  fs.mkdirSync(path.dirname(path.join(root, RATCHET_BASELINE)), { recursive: true });
  fs.writeFileSync(path.join(root, RATCHET_BASELINE), `${JSON.stringify(doc, null, 2)}\n`);
}

function runCli(root, args = [], env = {}) {
  const r = spawnSync(process.execPath, [CHECK, '--root', root, ...args, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env } });
  let json;
  try { json = JSON.parse(r.stdout); } catch { json = null; }
  return { code: r.status, json, out: r.stdout, err: r.stderr };
}
const errorsOf = (json, rule) => (json?.data?.findings ?? []).filter((f) => f.level === 'error' && (!rule || f.rule === rule));

// 合规的最小受保护仓库：所有文件互相可达、无死导出/孤儿，且依赖方向合法。
function cleanFixture() {
  return makeRepo({
    'package.json': `${JSON.stringify({ name: 'fixture', private: true, type: 'module' }, null, 2)}\n`,
    'core/foundation/lib.mjs': 'export const used = 1;\n',
    'core/foundation/consumer.mjs': "import { used } from './lib.mjs';\nexport const value = used + 1;\n",
    'packages/audio/audio-lib.mjs': 'export const audio = 1;\n',
    'core/api/entry.mjs': "import { value } from '../foundation/consumer.mjs';\nimport { audio } from '../../packages/audio/audio-lib.mjs';\nexport const out = value + audio;\n",
    'tools/use.mjs': "import { out } from '../core/api/entry.mjs';\nconsole.log(out);\n",
    [DEAD_BASELINE]: DEAD_BASE_EMPTY,
  });
}

test('① 反向越界依赖必红 → 修正为白名单内导入 → 转绿（CLI 退出码 4 → 0）', () => {
  recordSamples('category1-reverse-dep', 1);
  const repo = cleanFixture();
  try {
    repo.write('core/foundation/bad.mjs', "import { out } from '../api/entry.mjs';\nexport const bad = out;\n");
    const red = runCli(repo.root, ['--only', ARCH_ID]);
    assert.equal(red.code, 4, red.err);
    const errs = errorsOf(red.json, ARCH_ID);
    assert.ok(errs.some((f) => /boundary\.reverse-dep/.test(f.message) && f.file === 'core/foundation/bad.mjs'), JSON.stringify(errs));
    // 修正：改为合法向下依赖（core/api 是最上层，foundation 不得反向引用）
    repo.write('core/foundation/bad.mjs', "import { used } from './lib.mjs';\nexport const bad = used;\n");
    const green = runCli(repo.root, ['--only', ARCH_ID]);
    assert.equal(green.code, 0, JSON.stringify(errorsOf(green.json, ARCH_ID)));
    // 同层越界互引（media -> backends，不在唯一白名单边里）也必红
    repo.write('core/media/m.mjs', "import { out } from '../backends/b.mjs';\nexport const mv = out;\n");
    repo.write('core/backends/b.mjs', 'export const out = 1;\n');
    const peer = analyzeArchBoundary({ files: [
      { rel: 'core/media/m.mjs', source: "import { out } from '../backends/b.mjs';\nexport const mv = out;\n" },
      { rel: 'core/backends/b.mjs', source: 'export const out = 1;\n' },
      { rel: 'core/foundation/lib.mjs', source: 'export const used = 1;\n' },
      { rel: 'core/foundation/consumer.mjs', source: "import { used } from './lib.mjs';\nexport const value = used + 1;\n" },
      { rel: 'packages/audio/audio-lib.mjs', source: 'export const audio = 1;\n' },
      { rel: 'core/api/entry.mjs', source: 'export const out = 1;\n' },
    ], acornMod: acorn });
    assert.ok(peer.findings.some((f) => f.code === 'boundary.peer-dep'), JSON.stringify(peer.findings));
  } finally { repo.cleanup(); }
});

test('① createRequire 白名单：只放行受审文件，其余受保护文件报越界动态加载；白名单文件缺失 fail-closed', () => {
  recordSamples('category1-create-require-allowlist', 2);
  const src = "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nexport const p = require('node:path');\n";
  const allow = new Map([['core/api/probe-custom.mjs', '测试夹具']]);
  const allowed = analyzeArchBoundary({ files: [{ rel: 'core/api/probe-custom.mjs', source: src }], acornMod: acorn, createRequireAllowlist: allow });
  assert.equal(allowed.findings.some((f) => f.code === 'boundary.dynamic-bypass'), false, JSON.stringify(allowed.findings));
  const denied = analyzeArchBoundary({ files: [{ rel: 'core/foundation/x.mjs', source: src }], acornMod: acorn, createRequireAllowlist: allow });
  assert.ok(denied.findings.some((f) => f.code === 'boundary.dynamic-bypass'), JSON.stringify(denied.findings));
  assert.ok(loadCreateRequireAllowlist().size >= 3, '受审 createRequire 白名单应已加载');
  assert.throws(() => loadCreateRequireAllowlist(new URL('file:///no-such-allowlist-anywhere.json')), '白名单缺失必须抛错 fail-closed');
});

test('① Node 22/24 内置模块兼容：node:sqlite 不误报，未知第三方包与伪造 node: 包仍 fail-closed', () => {
  recordSamples('category1-node22-builtins', 2);
  assert.equal(isNodeBuiltin('node:sqlite'), true, 'Node 22 的 module.builtinModules 不一定列出 node:sqlite，必须显式兼容');
  assert.equal(isNodeBuiltin('sqlite'), true);
  assert.equal(isNodeBuiltin('node:not-a-real-builtin'), false);
  assert.equal(isNodeBuiltin('left-pad'), false);
  const sqlite = analyzeArchBoundary({ files: [{ rel: 'core/foundation/sqlite-compat.mjs', source: "export async function loadSqlite() { return import('node:sqlite'); }\n" }], acornMod: acorn });
  assert.equal(sqlite.findings.some((f) => f.code === 'boundary.undeclared-package'), false, JSON.stringify(sqlite.findings));
  const bad = analyzeArchBoundary({ files: [{ rel: 'core/foundation/bad-pkg.mjs', source: "import { x } from 'node:not-a-real-builtin';\nexport const y = x;\n" }], acornMod: acorn });
  assert.ok(bad.findings.some((f) => f.code === 'boundary.undeclared-package'), JSON.stringify(bad.findings));
});

test('① createRequire 别名/命名空间与 module.require / globalThis.require 绕过门禁必红', () => {
  recordSamples('category1-create-require-bypass-aliases', 4);
  const archFindings = (rel, source) => analyzeArchBoundary({ files: [{ rel, source }], acornMod: acorn }).findings;
  // ① import * as mod + mod.createRequire（含可选链）
  const nsMember = archFindings('core/foundation/bypass-ns.mjs', "import * as mod from 'node:module';\nexport const cr = mod.createRequire(import.meta.url);\nexport const cr2 = mod?.createRequire?.(import.meta.url);\n");
  assert.ok(nsMember.some((f) => f.code === 'boundary.dynamic-bypass'), JSON.stringify(nsMember));
  // ② mod['createRequire'] 静态计算属性（含默认导入对象）
  const computed = archFindings('core/foundation/bypass-computed.mjs', "import mod from 'node:module';\nexport const cr = mod['createRequire'](import.meta.url);\n");
  assert.ok(computed.some((f) => f.code === 'boundary.dynamic-bypass'), JSON.stringify(computed));
  // ③ import { createRequire as cr } + cr(...) 与解构/局部赋值别名
  const namedAlias = archFindings('core/foundation/bypass-alias.mjs', "import { createRequire as cr } from 'node:module';\nconst { createRequire: cr2 } = require('node:module');\nexport const a = cr(import.meta.url);\nexport const b = cr2(import.meta.url);\nexport function callNamed(p) { return p; }\n");
  assert.ok(namedAlias.some((f) => f.code === 'boundary.dynamic-bypass'), JSON.stringify(namedAlias));
  const localAlias = archFindings('core/foundation/bypass-local.mjs', "import * as mod from 'node:module';\nconst cr = mod.createRequire;\nexport const a = cr(import.meta.url);\n");
  assert.ok(localAlias.some((f) => f.code === 'boundary.dynamic-bypass'), JSON.stringify(localAlias));
  // ④ module.require / globalThis.require / global.require（非字面量 → dynamic-bypass；未声明包 → undeclared-package）
  const memberRequire = archFindings('core/foundation/bypass-require.mjs', "export function a(n) { return module.require(n); }\nexport function b(n) { return globalThis.require(n); }\nexport function c(n) { return global.require(n); }\nexport const d = module.require('left-pad');\n");
  assert.ok(memberRequire.some((f) => f.code === 'boundary.dynamic-bypass'), JSON.stringify(memberRequire));
  assert.ok(memberRequire.some((f) => f.code === 'boundary.undeclared-package'), JSON.stringify(memberRequire));
});

test('① 越出 DAG / 路径逃逸 / 动态绕过 / 未声明第三方包 必红', () => {
  recordSamples('category1-outside-and-bypass', 5);
  const repo = cleanFixture();
  try {
    repo.write('core/foundation/out.mjs', "import { x } from '../../beiming/legacy.mjs';\nexport const o = x;\n");
    repo.write('core/foundation/dyn.mjs', 'export async function load(name) { return import(name); }\n');
    repo.write('core/foundation/pkg.mjs', "import { thing } from 'left-pad';\nexport const p = thing;\n");
    repo.write('core/foundation/esc.mjs', "import { z } from '../../../../outside.mjs';\nexport const e = z;\n");
    const red = runCli(repo.root, ['--only', ARCH_ID]);
    assert.equal(red.code, 4, red.err);
    const msgs = errorsOf(red.json, ARCH_ID).map((f) => f.message).join('\n');
    assert.match(msgs, /boundary\.outside-dag/);
    assert.match(msgs, /boundary\.dynamic-bypass/);
    assert.match(msgs, /boundary\.undeclared-package/);
    assert.match(msgs, /boundary\.path-escape/);
    for (const rel of ['core/foundation/out.mjs', 'core/foundation/dyn.mjs', 'core/foundation/pkg.mjs', 'core/foundation/esc.mjs']) repo.remove(rel);
    const green = runCli(repo.root, ['--only', ARCH_ID]);
    assert.equal(green.code, 0, JSON.stringify(errorsOf(green.json, ARCH_ID)));
  } finally { repo.cleanup(); }
});

test('② 死导出 / 孤儿模块 / 循环依赖 必红 → 修复后转绿', () => {
  recordSamples('category2-dead-orphan-cycle', 3);
  const repo = cleanFixture();
  try {
    // 死导出
    repo.write('core/foundation/lib.mjs', 'export const used = 1;\nexport const deadByName = 2;\n');
    const redDead = runCli(repo.root, ['--only', DEAD_ID]);
    assert.equal(redDead.code, 4, redDead.err);
    assert.ok(errorsOf(redDead.json, DEAD_ID).some((f) => /dead-code\.dead-export/.test(f.message) && /deadByName/.test(f.message)), JSON.stringify(errorsOf(redDead.json, DEAD_ID)));
    repo.write('core/foundation/lib.mjs', 'export const used = 1;\n');
    const greenDead = runCli(repo.root, ['--only', DEAD_ID]);
    assert.equal(greenDead.code, 0, JSON.stringify(errorsOf(greenDead.json, DEAD_ID)));

    // 孤儿模块
    repo.write('core/foundation/zzorphan9.mjs', 'export const lonely = 1;\n');
    const redOrphan = runCli(repo.root, ['--only', DEAD_ID]);
    assert.equal(redOrphan.code, 4, redOrphan.err);
    assert.ok(errorsOf(redOrphan.json, DEAD_ID).some((f) => /dead-code\.orphan-module/.test(f.message) && f.file === 'core/foundation/zzorphan9.mjs'), JSON.stringify(errorsOf(redOrphan.json, DEAD_ID)));
    repo.remove('core/foundation/zzorphan9.mjs');
    assert.equal(runCli(repo.root, ['--only', DEAD_ID]).code, 0);

    // 循环依赖（arch-boundary 的环检；死代码规则不管环）
    repo.write('core/foundation/lib.mjs', "import { value } from './consumer.mjs';\nexport const used = 1;\nexport const link = value;\n");
    const redCycle = analyzeArchBoundary({ files: [
      { rel: 'core/foundation/lib.mjs', source: "import { value } from './consumer.mjs';\nexport const used = 1;\nexport const link = value;\n" },
      { rel: 'core/foundation/consumer.mjs', source: "import { used } from './lib.mjs';\nexport const value = used + 1;\n" },
    ], acornMod: acorn });
    assert.ok(redCycle.findings.some((f) => f.code === 'boundary.cycle'), JSON.stringify(redCycle.findings));
    repo.write('core/foundation/lib.mjs', 'export const used = 1;\n');
    const greenCycle = runCli(repo.root, ['--only', ARCH_ID]);
    assert.equal(greenCycle.code, 0, JSON.stringify(errorsOf(greenCycle.json, ARCH_ID)));
  } finally { repo.cleanup(); }
});

test('② 死代码棘轮基线：存量未清理时不误报过期，新增违规照报；存量恢复使用或清理后必报 stale-baseline', () => {
  recordSamples('category2-baseline-ratchet', 3);
  assert.equal(parseDeadBaseline('{bad').ok, false);
  assert.equal(parseDeadBaseline('{"schemaVersion":1,"rule":"nanolize.dead-code","deadExports":{},"deadExports":{}}').ok, false, '重复 JSON 键 fail-closed');
  const repo = cleanFixture();
  const writeBaseline = (deadExports, orphans) => repo.write(DEAD_BASELINE, JSON.stringify({ schemaVersion: 1, rule: DEAD_ID, deadExports, orphans }, null, 2) + '\n');
  try {
    // 存量死导出仍在：基线命中，不得误报 stale-baseline，也不得报新增 dead-export
    repo.write('core/foundation/lib.mjs', 'export const used = 1;\nexport const legacyDead = 2;\n');
    writeBaseline({ 'core/foundation/lib.mjs': ['legacyDead'] }, []);
    const kept = runCli(repo.root, ['--only', DEAD_ID]);
    assert.equal(kept.code, 0, JSON.stringify(errorsOf(kept.json, DEAD_ID)));
    // 未登记的新死导出照报；存量本身不算 stale
    repo.write('core/foundation/lib.mjs', 'export const used = 1;\nexport const legacyDead = 2;\nexport const freshDead = 3;\n');
    const fresh = runCli(repo.root, ['--only', DEAD_ID]);
    assert.equal(fresh.code, 4, fresh.err);
    const freshErrs = errorsOf(fresh.json, DEAD_ID);
    assert.ok(freshErrs.some((f) => /dead-code\.dead-export/.test(f.message) && /freshDead/.test(f.message)), JSON.stringify(freshErrs));
    assert.equal(freshErrs.some((f) => /stale-baseline/.test(f.message)), false, '存量仍死时不应报 stale-baseline');
    repo.write('core/foundation/lib.mjs', 'export const used = 1;\nexport const legacyDead = 2;\n');
    // 基线条目恢复使用（被 consumer 导入）→ stale-baseline 必红
    repo.write('core/foundation/consumer.mjs', "import { used, legacyDead } from './lib.mjs';\nexport const value = used + legacyDead;\n");
    const usedRed = runCli(repo.root, ['--only', DEAD_ID]);
    assert.equal(usedRed.code, 4, usedRed.err);
    assert.ok(errorsOf(usedRed.json, DEAD_ID).some((f) => /dead-code\.stale-baseline/.test(f.message) && /legacyDead/.test(f.message)), JSON.stringify(errorsOf(usedRed.json, DEAD_ID)));
    // 基线条目已被清理（声明删除）→ stale-baseline 必红
    repo.write('core/foundation/consumer.mjs', "import { used } from './lib.mjs';\nexport const value = used + 1;\n");
    repo.write('core/foundation/lib.mjs', 'export const used = 1;\n');
    const goneRed = runCli(repo.root, ['--only', DEAD_ID]);
    assert.equal(goneRed.code, 4, goneRed.err);
    assert.ok(errorsOf(goneRed.json, DEAD_ID).some((f) => /dead-code\.stale-baseline/.test(f.message) && /legacyDead/.test(f.message)), JSON.stringify(errorsOf(goneRed.json, DEAD_ID)));

    // 孤儿基线双边：孤儿仍在且其导出已登记 → PASS；文件被导入后不再孤儿 → stale-baseline 必红
    repo.write('core/foundation/zzorphanbase.mjs', 'export const lonelyOrphan = 1;\n');
    writeBaseline({ 'core/foundation/zzorphanbase.mjs': ['lonelyOrphan'] }, ['core/foundation/zzorphanbase.mjs']);
    const orphanKept = runCli(repo.root, ['--only', DEAD_ID]);
    assert.equal(orphanKept.code, 0, JSON.stringify(errorsOf(orphanKept.json, DEAD_ID)));
    repo.write('tools/use.mjs', "import { out } from '../core/api/entry.mjs';\nimport { lonelyOrphan } from '../core/foundation/zzorphanbase.mjs';\nconsole.log(out, lonelyOrphan);\n");
    writeBaseline({}, ['core/foundation/zzorphanbase.mjs']);
    const orphanStale = runCli(repo.root, ['--only', DEAD_ID]);
    assert.equal(orphanStale.code, 4, orphanStale.err);
    assert.ok(errorsOf(orphanStale.json, DEAD_ID).some((f) => /dead-code\.stale-baseline/.test(f.message) && /孤儿模块 core\/foundation\/zzorphanbase\.mjs/.test(f.message)), JSON.stringify(errorsOf(orphanStale.json, DEAD_ID)));
  } finally { repo.cleanup(); }
});

test('② export * as namespace 重导出：命名需求传播为目标模块整模块消费（三文件夹具）', () => {
  recordSamples('category2-namespace-reexport', 3);
  const leaf = { rel: 'core/foundation/leaf.mjs', source: 'export const retainedThroughNamespace = 1;\n' };
  const barrel = { rel: 'core/foundation/barrel.mjs', source: "export * as library from './leaf.mjs';\n" };
  const consumer = { rel: 'core/foundation/consumer.mjs', source: "import { library } from './barrel.mjs';\nexport const use = library.retainedThroughNamespace;\n" };
  const allow = { deadExports: {}, orphans: new Set() };
  // 消费者命名导入 library 并使用：需求经 barrel 传播为 leaf 的整模块消费，retainedThroughNamespace 不得报死导出
  const used = analyzeDeadCode({ files: [leaf, barrel, consumer], acornMod: acorn, publicRoots: new Set(['core/foundation/consumer.mjs']), allowList: allow });
  const usedDead = used.deadExports.map((d) => `${d.rel}#${d.name}`);
  assert.equal(usedDead.includes('core/foundation/leaf.mjs#retainedThroughNamespace'), false, JSON.stringify(usedDead));
  assert.equal(usedDead.includes('core/foundation/barrel.mjs#library'), false, JSON.stringify(usedDead));
  // 无人导入 library：不得无条件把需求传成 *，leaf 的导出仍必须报死导出（barrel 的 library 同样死）
  const unused = analyzeDeadCode({ files: [leaf, barrel], acornMod: acorn, publicRoots: new Set(), allowList: allow });
  const unusedDead = unused.deadExports.map((d) => `${d.rel}#${d.name}`);
  assert.ok(unusedDead.includes('core/foundation/leaf.mjs#retainedThroughNamespace'), JSON.stringify(unusedDead));
  assert.ok(unusedDead.includes('core/foundation/barrel.mjs#library'), JSON.stringify(unusedDead));
  // 普通 export * 重导出语义保持不变：消费者命名导入 retainedThroughNamespace 时命中的是 leaf 的同名导出
  const starBarrel = { rel: 'core/foundation/star.mjs', source: "export * from './leaf.mjs';\n" };
  const starConsumer = { rel: 'core/foundation/star-consumer.mjs', source: "import { retainedThroughNamespace } from './star.mjs';\nexport const s = retainedThroughNamespace;\n" };
  const star = analyzeDeadCode({ files: [leaf, starBarrel, starConsumer], acornMod: acorn, publicRoots: new Set(['core/foundation/star-consumer.mjs']), allowList: allow });
  assert.equal(star.deadExports.some((d) => d.rel === 'core/foundation/leaf.mjs'), false, JSON.stringify(star.deadExports));
});

test('② 需求跨非受保护 barrel 传播：tools/barrel `export * as library` → tools/consumer 命名导入使用不误报死导出', () => {
  recordSamples('category2-nonprotected-barrel', 2);
  const leaf = { rel: 'core/foundation/leaf.mjs', source: 'export const retainedThroughNamespace = 1;\n' };
  const barrel = { rel: 'tools/barrel.mjs', source: "export * as library from '../core/foundation/leaf.mjs';\n" };
  const consumer = { rel: 'tools/consumer.mjs', source: "import { library } from './barrel.mjs';\nexport const use = library.retainedThroughNamespace;\n" };
  const allow = { deadExports: {}, orphans: new Set() };
  // consumer（非受保护）命名导入 library 并使用：需求经非受保护 barrel 传播为 leaf 的整模块消费，不得误报死导出
  const used = analyzeDeadCode({ files: [leaf, barrel, consumer], acornMod: acorn, publicRoots: new Set(), allowList: allow });
  assert.equal(used.deadExports.length, 0, JSON.stringify(used.deadExports));
  assert.equal(used.orphans.length, 0, JSON.stringify(used.orphans));
  // 无人导入 library：非受保护 barrel 不报死导出，但受保护 leaf 的导出仍必须报死导出
  const unused = analyzeDeadCode({ files: [leaf, barrel], acornMod: acorn, publicRoots: new Set(), allowList: allow });
  const dead = unused.deadExports.map((d) => `${d.rel}#${d.name}`);
  assert.ok(dead.includes('core/foundation/leaf.mjs#retainedThroughNamespace'), JSON.stringify(dead));
  assert.equal(dead.some((x) => x.startsWith('tools/')), false, '非受保护文件不参与死导出报告');
});

test('② 具名重导出不得在 publicRoot / import * 下放大为 *：未转发导出仍必报死导出', () => {
  recordSamples('category2-named-reexport-no-amplify', 2);
  const helper = { rel: 'core/foundation/helper.mjs', source: 'export const usedFn = 1;\nexport const unusedFn = 2;\n' };
  const barrel = { rel: 'tools/barrel.mjs', source: "export { usedFn } from '../core/foundation/helper.mjs';\n" };
  const allow = { deadExports: {}, orphans: new Set() };
  // publicRoot 是 barrel：只转发 usedFn，helper 的 unusedFn 仍必报死导出、usedFn 不误报
  const pub = analyzeDeadCode({ files: [helper, barrel], acornMod: acorn, publicRoots: new Set(['tools/barrel.mjs']), allowList: allow });
  const pubDead = pub.deadExports.map((d) => `${d.rel}#${d.name}`);
  assert.ok(pubDead.includes('core/foundation/helper.mjs#unusedFn'), JSON.stringify(pubDead));
  assert.equal(pubDead.includes('core/foundation/helper.mjs#usedFn'), false, JSON.stringify(pubDead));
  // import * as B from barrel：整模块导入 barrel 也不得把 helper 未转发导出放大成活引用
  const consumer = { rel: 'tools/consumer.mjs', source: "import * as B from './barrel.mjs';\nexport const v = B.usedFn;\n" };
  const ns = analyzeDeadCode({ files: [helper, barrel, consumer], acornMod: acorn, publicRoots: new Set(['tools/consumer.mjs']), allowList: allow });
  const nsDead = ns.deadExports.map((d) => `${d.rel}#${d.name}`);
  assert.ok(nsDead.includes('core/foundation/helper.mjs#unusedFn'), JSON.stringify(nsDead));
  assert.equal(nsDead.includes('core/foundation/helper.mjs#usedFn'), false, JSON.stringify(nsDead));
});

test('③ 核心目录 Token/LOC 棘轮：超线、新增未登记核心文件、收缩未下调基线 必红 → 恢复转绿', () => {
  recordSamples('category3-ratchet', 3);
  const repo = cleanFixture();
  try {
    writeRatchetBaseline(repo.root);
    const ok = runCli(repo.root, ['--only', RATCHET_ID]);
    assert.equal(ok.code, 0, JSON.stringify(errorsOf(ok.json, RATCHET_ID)));

    // 超线（LOC 与 Token 同时增长）
    const grown = 'export const used = 1;\nexport const a = 2;\nexport const b = 3;\nexport const c = 4;\nexport const d = 5;\n';
    repo.write('core/foundation/lib.mjs', grown);
    const redOver = runCli(repo.root, ['--only', RATCHET_ID]);
    assert.equal(redOver.code, 4, redOver.err);
    const overMsgs = errorsOf(redOver.json, RATCHET_ID).map((f) => f.message).join('\n');
    assert.match(overMsgs, /ratchet\.loc-over/);
    assert.match(overMsgs, /ratchet\.token-over/);
    repo.write('core/foundation/lib.mjs', 'export const used = 1;\n');
    assert.equal(runCli(repo.root, ['--only', RATCHET_ID]).code, 0);

    // 新增未登记核心文件（零豁免）
    repo.write('core/api/newcore.mjs', 'export const fresh = 1;\n');
    const redNew = runCli(repo.root, ['--only', RATCHET_ID]);
    assert.equal(redNew.code, 4, redNew.err);
    assert.ok(errorsOf(redNew.json, RATCHET_ID).some((f) => /ratchet\.new-core-file/.test(f.message) && f.file === 'core/api/newcore.mjs'));
    repo.remove('core/api/newcore.mjs');

    // 收缩必须下调基线锁死战果
    repo.write('core/foundation/lib.mjs', 'export const used = 2;\n');
    const redShrink = runCli(repo.root, ['--only', RATCHET_ID]);
    // 同 LOC 同 Token（只改字面量）不触发基线过期；再删一行才触发
    assert.equal(redShrink.code, 0);
    repo.write('core/foundation/lib.mjs', 'export const used = 2;\n');
    repo.write(RATCHET_BASELINE, JSON.stringify({ schemaVersion: 1, rule: RATCHET_ID, files: { 'core/foundation/lib.mjs': { loc: 2, tokens: 10 } } }, null, 2));
    const redStale = runCli(repo.root, ['--only', RATCHET_ID]);
    assert.equal(redStale.code, 4, redStale.err);
    assert.ok(errorsOf(redStale.json, RATCHET_ID).some((f) => /ratchet\.baseline-stale/.test(f.message)));
    writeRatchetBaseline(repo.root);
    // 原基线多出一条已不存在的文件时同步报过期
    const r = parseRatchetBaseline('{"schemaVersion":1,"rule":"nanolize.token-loc-ratchet","files":{"core/gone.mjs":{"loc":1,"tokens":2}}}');
    assert.equal(r.ok, true);
    const staleEntry = analyzeRatchet({ files: [{ rel: 'core/foundation/lib.mjs', source: 'export const used = 2;\n' }], baseline: r, acornMod: acorn });
    assert.ok(staleEntry.findings.some((f) => f.code === 'ratchet.baseline-stale' && /core\/gone\.mjs/.test(f.message)));
  } finally { repo.cleanup(); }
});

test('④ Tripwire 确定性完整性哨兵：缺失关键规则 / 假绿空壳 / 0 样本 必红；正常全绿', () => {
  recordSamples('category4-integrity-sentinel', 4);
  const good = integritySentinel({ acornMod: acorn, rules: [archRule, deadRule, ratchetRule] });
  assert.equal(good.ok, true, JSON.stringify(good.failures));
  assert.equal(good.total, 11);
  // 缺失关键检查项 → 必红
  const missing = integritySentinel({ acornMod: acorn, rules: [archRule, deadRule] });
  assert.equal(missing.ok, false);
  assert.ok(missing.failures.some((f) => f.name === 'rule-registry' && /nanolize\.token-loc-ratchet/.test(f.detail)), JSON.stringify(missing.failures));
  // 假绿空壳：arch 永远返回空 → 确定性哨兵必红
  const stubArch = integritySentinel({ acornMod: acorn, rules: [archRule, deadRule, ratchetRule], analyzers: { arch: () => ({ findings: [] }), dead: analyzeDeadCode, ratchet: analyzeRatchet } });
  assert.equal(stubArch.ok, false);
  assert.ok(stubArch.failures.some((f) => f.name === 'canary:reverse-dep'));
  // 0 样本被绕过（空输入返回无错）→ 必红
  const stubZero = integritySentinel({ acornMod: acorn, rules: [archRule, deadRule, ratchetRule], analyzers: {
    arch: (a) => (a.files.length ? analyzeArchBoundary(a) : { findings: [] }),
    dead: analyzeDeadCode,
    ratchet: analyzeRatchet,
  } });
  assert.equal(stubZero.ok, false);
  assert.ok(stubZero.failures.some((f) => f.name === 'canary:zero-sample'), JSON.stringify(stubZero.failures));
});

test('④ Tripwire 种子金丝雀反作弊哨兵：可复现、可击杀假绿空壳、支持环境变量种子日志', () => {
  recordSamples('category4-canary-sentinel', 4);
  const a = canarySentinel({ acornMod: acorn, seed: 0x12345678, iterations: 4 });
  const b = canarySentinel({ acornMod: acorn, seed: 0x12345678, iterations: 4 });
  assert.equal(a.ok, true, JSON.stringify(a.failures));
  assert.equal(b.ok, true);
  assert.equal(a.total, 16);
  assert.deepEqual(a.probes, b.probes, '同一 seed 必须生成完全相同的探针集合（确定可复现）');
  const c = canarySentinel({ acornMod: acorn, seed: 0x87654321, iterations: 4 });
  assert.notDeepEqual(a.probes, c.probes, '不同 seed 应生成不同探针');
  // 假绿空壳检查器必被击杀
  const stub = canarySentinel({ acornMod: acorn, seed: 0x12345678, iterations: 3, analyzers: { arch: () => ({ findings: [] }), dead: () => ({ deadExports: [], orphans: [] }), ratchet: () => ({ findings: [] }) } });
  assert.equal(stub.ok, false);
  assert.equal(stub.failures.length, stub.total, '所有金丝雀探针都应检出空壳假绿');
  // 只伪造其中一个门禁也必被击杀
  const half = canarySentinel({ acornMod: acorn, seed: 0x12345678, iterations: 2, analyzers: { arch: analyzeArchBoundary, dead: analyzeDeadCode, ratchet: () => ({ findings: [] }) } });
  assert.equal(half.ok, false);
  assert.ok(half.failures.every((f) => /ratchet/.test(f.name)));

  // CLI：默认种子与 env 覆盖都打印 seed；非法种子 fail-closed
  const repo = cleanFixture();
  try {
    const def = runCli(repo.root, ['--only', 'nanolize.tripwire']);
    assert.equal(def.code, 0, def.err);
    const info = (def.json?.data?.findings ?? []).find((f) => f.rule === 'nanolize.tripwire' && f.level === 'info');
    assert.match(info.message, new RegExp(`seed=0x${(DEFAULT_SEED >>> 0).toString(16)}`), info.message);
    const custom = runCli(repo.root, ['--only', 'nanolize.tripwire'], { [ENV_SEED]: '0xdeadbeef' });
    assert.equal(custom.code, 0, custom.err);
    assert.match((custom.json?.data?.findings ?? []).find((f) => f.level === 'info').message, /seed=0xdeadbeef/);
    const bad = runCli(repo.root, ['--only', 'nanolize.tripwire'], { [ENV_SEED]: 'not-a-seed' });
    assert.equal(bad.code, 4, bad.err);
    assert.ok(errorsOf(bad.json, 'nanolize.tripwire').some((f) => /tripwire\.invalid-seed/.test(f.message)));
  } finally { repo.cleanup(); }
});

test('⑤ CONSUMER_ROOTS 顶层符号链接 fail-closed：仓外逃逸、悬空与仓内链接必红（不再静默 continue）', (t) => {
  recordSamples('fail-closed-consumer-root-symlink', 3);
  const repo = cleanFixture();
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-nano-outside-')));
  const tryLink = (target, link) => {
    try { fs.symlinkSync(target, link); return true; } catch (err) {
      if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) return false;
      throw err;
    }
  };
  try {
    // examples -> 仓外目录（逃逸）
    if (!tryLink(outside, path.join(repo.root, 'examples'))) { t.diagnostic('跳过符号链接负测（无权限）'); return; }
    fs.writeFileSync(path.join(outside, 'evil.mjs'), 'export const evil = ;\n');
    const escaped = runCli(repo.root, ['--only', DEAD_ID]);
    assert.equal(escaped.code, 4, escaped.err);
    assert.ok(errorsOf(escaped.json, DEAD_ID).some((f) => /fs\.symlink-escape/.test(f.message) && f.file === 'examples'), JSON.stringify(errorsOf(escaped.json, DEAD_ID)));
    fs.unlinkSync(path.join(repo.root, 'examples'));
    // site -> 悬空目标
    if (!tryLink(path.join(os.tmpdir(), 'bm-nano-no-such-site-target'), path.join(repo.root, 'site'))) { t.diagnostic('跳过 dangling symlink'); return; }
    const dangling = runCli(repo.root, ['--only', DEAD_ID]);
    assert.equal(dangling.code, 4, dangling.err);
    assert.ok(errorsOf(dangling.json, DEAD_ID).some((f) => /fs\.symlink/.test(f.message) && f.file === 'site'), JSON.stringify(errorsOf(dangling.json, DEAD_ID)));
    fs.unlinkSync(path.join(repo.root, 'site'));
    // site -> 仓内目录（符号链接本身同样 fail-closed）
    if (!tryLink(path.join(repo.root, 'tools'), path.join(repo.root, 'site'))) { t.diagnostic('跳过 in-repo symlink'); return; }
    const inside = runCli(repo.root, ['--only', DEAD_ID]);
    assert.equal(inside.code, 4, inside.err);
    assert.ok(errorsOf(inside.json, DEAD_ID).some((f) => /fs\.symlink/.test(f.message) && f.file === 'site'), JSON.stringify(errorsOf(inside.json, DEAD_ID)));
  } finally {
    try { fs.unlinkSync(path.join(outside, 'evil.mjs')); } catch { /* 已删 */ }
    repo.cleanup();
    removeTempDir(outside);
  }
});

test('⑤ 共享排除：.claude/worktrees 下非法语法文件被跳过，自定义 skip 不覆盖默认排除', () => {
  recordSamples('fail-closed-shared-exclusions', 2);
  const repo = cleanFixture();
  try {
    writeRatchetBaseline(repo.root);
    repo.write('.claude/hooks/ok.mjs', 'export const ok = 1;\n');
    repo.write('.claude/worktrees/other/core/foundation/broken.mjs', 'export const x = ;\n');
    // 传自定义 skip（只排除 never-match）：默认的 isSkipped/isArchive 仍必须生效（OR 组合）
    const scanned = collectFiles(repo.root, ['.claude'], { skip: (rel) => rel.includes('never-match') });
    assert.deepEqual(scanned.findings.filter((f) => !f.info), [], JSON.stringify(scanned.findings));
    assert.equal(scanned.files.some((f) => f.rel.startsWith('.claude/worktrees/')), false, JSON.stringify(scanned.files.map((f) => f.rel)));
    assert.ok(scanned.files.some((f) => f.rel === '.claude/hooks/ok.mjs'), '未排除的 .claude 文件仍应被扫描');
    // 四条 nanolize 规则实跑：临时工作树里的坏语法不得污染死导出分析或触发解析错误
    const res = runCli(repo.root, ['--only', 'nanolize']);
    assert.equal(res.code, 0, JSON.stringify(errorsOf(res.json)));
  } finally { repo.cleanup(); }
});

test('⑤ fail-closed：语法错误 / 缺受保护目录 / 0 样本 / 不可读文件与目录 / 符号链接逃逸悬空循环', (t) => {
  recordSamples('fail-closed-negatives', 7);
  // 语法错误：三项规则都报错
  const repo = cleanFixture();
  try {
    repo.write('core/foundation/broken.mjs', 'export const x = ;\n');
    const arch = runCli(repo.root, ['--only', ARCH_ID]);
    assert.equal(arch.code, 4);
    assert.ok(errorsOf(arch.json, ARCH_ID).some((f) => /boundary\.parse-error/.test(f.message)));
  } finally { repo.cleanup(); }

  const repo2 = cleanFixture();
  try {
    repo2.write('core/foundation/broken.mjs', 'export const x = ;\n');
    repo2.write(RATCHET_BASELINE, `${JSON.stringify({ schemaVersion: 1, rule: RATCHET_ID, files: {} }, null, 2)}\n`);
    const ratchet = runCli(repo2.root, ['--only', RATCHET_ID]);
    assert.equal(ratchet.code, 4);
    assert.ok(errorsOf(ratchet.json, RATCHET_ID).some((f) => /ratchet\.parse-error/.test(f.message)));
    const dead = runCli(repo2.root, ['--only', DEAD_ID]);
    assert.equal(dead.code, 4);
    assert.ok(errorsOf(dead.json, DEAD_ID).some((f) => /dead-code\.parse-error/.test(f.message)), JSON.stringify(errorsOf(dead.json, DEAD_ID)));
  } finally { repo2.cleanup(); }

  // 缺受保护目录
  const repo3 = makeRepo({ 'package.json': '{"name":"f","private":true,"type":"module"}\n', 'core/foundation/a.mjs': 'export const a = 1;\n' });
  try {
    const missing = runCli(repo3.root, ['--only', ARCH_ID]);
    assert.equal(missing.code, 4);
    assert.ok(errorsOf(missing.json, ARCH_ID).some((f) => /fs\.missing-root/.test(f.message)), JSON.stringify(errorsOf(missing.json, ARCH_ID)));
  } finally { repo3.cleanup(); }

  // 0 样本（受保护目录存在但没有 JS 文件）
  const repo4 = makeRepo({ 'core/foundation/.keep': '' });
  try {
    assert.ok(analyzeArchBoundary({ files: [], acornMod: acorn }).findings.some((f) => f.code === 'boundary.zero-samples'));
    assert.equal(analyzeDeadCode({ files: [], acornMod: acorn }).zeroSamples, true);
    assert.ok(analyzeRatchet({ files: [], baseline: { files: {} }, acornMod: acorn }).findings.some((f) => f.code === 'ratchet.zero-samples'));
    fs.mkdirSync(path.join(repo4.root, 'core/foundation'), { recursive: true });
    fs.mkdirSync(path.join(repo4.root, 'packages/audio'), { recursive: true });
    const zero = runCli(repo4.root, ['--only', ARCH_ID]);
    assert.equal(zero.code, 4);
    assert.ok(errorsOf(zero.json, ARCH_ID).some((f) => /0 样本/.test(f.message)), JSON.stringify(errorsOf(zero.json, ARCH_ID)));
  } finally { repo4.cleanup(); }

  // 损坏 / 重复键 / 结构非法基线
  const repo5 = cleanFixture();
  try {
    repo5.write(DEAD_BASELINE, '{not json');
    const badJson = runCli(repo5.root, ['--only', DEAD_ID]);
    assert.equal(badJson.code, 4);
    assert.ok(errorsOf(badJson.json, DEAD_ID).some((f) => /无法解析/.test(f.message)));
    repo5.write(DEAD_BASELINE, '{"schemaVersion":1,"rule":"nanolize.dead-code","deadExports":{},"deadExports":{}}');
    assert.equal(runCli(repo5.root, ['--only', DEAD_ID]).code, 4, '重复 JSON 键 fail-closed');
    repo5.write(DEAD_BASELINE, '{"schemaVersion":2,"rule":"nanolize.dead-code"}');
    assert.equal(runCli(repo5.root, ['--only', DEAD_ID]).code, 4, '结构非法 fail-closed');
    repo5.write(DEAD_BASELINE, DEAD_BASE_EMPTY);
    repo5.write(RATCHET_BASELINE, '{"schemaVersion":1,"rule":"nanolize.token-loc-ratchet","files":{"../escape.mjs":{"loc":1,"tokens":1}}}');
    assert.equal(runCli(repo5.root, ['--only', RATCHET_ID]).code, 4, '非法路径键 fail-closed');
  } finally { repo5.cleanup(); }

  // 不可读文件与目录（POSIX 且有权限）
  if (canTestPosixPerms) {
    const repo6 = cleanFixture();
    try {
      const secret = path.join(repo6.root, 'core/foundation/secret.mjs');
      fs.writeFileSync(secret, 'export const s = 1;\n');
      fs.chmodSync(secret, 0o000);
      const unreadableFile = runCli(repo6.root, ['--only', ARCH_ID]);
      assert.equal(unreadableFile.code, 4);
      assert.ok(errorsOf(unreadableFile.json, ARCH_ID).some((f) => /fs\.unreadable/.test(f.message)), JSON.stringify(errorsOf(unreadableFile.json, ARCH_ID)));
      fs.chmodSync(secret, 0o644);
      const dir = path.join(repo6.root, 'core/foundation/locked');
      fs.mkdirSync(dir, { recursive: true });
      fs.chmodSync(dir, 0o000);
      const unreadableDir = runCli(repo6.root, ['--only', ARCH_ID]);
      fs.chmodSync(dir, 0o755);
      assert.equal(unreadableDir.code, 4);
      assert.ok(errorsOf(unreadableDir.json, ARCH_ID).some((f) => /fs\.unreadable/.test(f.message)), JSON.stringify(errorsOf(unreadableDir.json, ARCH_ID)));
    } finally { repo6.cleanup(); }
  } else {
    t.diagnostic('跳过 POSIX 权限负测（Windows 或 root）');
  }

  // 符号链接：逃逸 / 悬空 / 循环 / 指向仓内目录
  const repo7 = cleanFixture();
  const outsideFile = path.join(os.tmpdir(), `bm-nano-outside-${process.pid}.mjs`);
  fs.writeFileSync(outsideFile, 'export const evil = 1;\n');
  try {
    const mk = (target, link) => {
      try { fs.symlinkSync(target, link); return true; } catch (err) {
        if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) return false;
        throw err;
      }
    };
    const linkEscape = path.join(repo7.root, 'core/foundation/escape.mjs');
    const linkDangling = path.join(repo7.root, 'core/foundation/dangling.mjs');
    const linkDir = path.join(repo7.root, 'core/foundation/dirlink.mjs');
    const linkLoopA = path.join(repo7.root, 'core/foundation/loop-a.mjs');
    const linkLoopB = path.join(repo7.root, 'core/foundation/loop-b.mjs');
    let enabled = mk(outsideFile, linkEscape) && mk(path.join(os.tmpdir(), 'bm-nano-no-such-file-xyz.mjs'), linkDangling) && mk(path.join(repo7.root, 'core/foundation'), linkDir) && mk(linkLoopB, linkLoopA) && mk(linkLoopA, linkLoopB);
    if (!enabled) { t.diagnostic('跳过符号链接负测（无权限创建 symlink）'); return; }
    const res = runCli(repo7.root, ['--only', ARCH_ID]);
    assert.equal(res.code, 4, res.err);
    const msgs = errorsOf(res.json, ARCH_ID).map((f) => f.message).join('\n');
    for (const rel of ['core/foundation/escape.mjs', 'core/foundation/dangling.mjs', 'core/foundation/dirlink.mjs', 'core/foundation/loop-a.mjs']) {
      assert.ok(errorsOf(res.json, ARCH_ID).some((f) => f.file === rel && /fs\.symlink/.test(f.message)), `符号链接 ${rel} 必须 fail-closed：${msgs}`);
    }
    // 合法仓内文件符号链接只记提示，不使规则变红
    for (const l of [linkEscape, linkDangling, linkDir, linkLoopA, linkLoopB]) { try { fs.unlinkSync(l); } catch { /* 已删 */ } }
    const inside = path.join(repo7.root, 'core/foundation/alias.mjs');
    if (!mk(path.join(repo7.root, 'core/foundation/lib.mjs'), inside)) { t.diagnostic('跳过仓内合法 symlink 正例'); return; }
    const okLink = runCli(repo7.root, ['--only', ARCH_ID]);
    assert.equal(okLink.code, 0, JSON.stringify(errorsOf(okLink.json, ARCH_ID)));
  } finally {
    try { fs.unlinkSync(outsideFile); } catch { /* 已删 */ }
    repo7.cleanup();
  }
});

test('本仓库自检：nanolize 四条规则全绿且打印真实样本分母（> 0）', () => {
  const res = runCli(ROOT, ['--only', 'nanolize']);
  assert.equal(res.code, 0, JSON.stringify(errorsOf(res.json)));
  const infos = (res.json?.data?.findings ?? []).filter((f) => f.level === 'info');
  const archInfo = infos.find((f) => /已扫描 \d+ 个受保护文件/.test(f.message));
  const deadInfo = infos.find((f) => /死代码静检：\d+ 个受保护文件/.test(f.message));
  const ratchetInfo = infos.find((f) => /Token\/LOC 棘轮：受保护核心源文件 \d+ 个/.test(f.message));
  const tripwireInfo = infos.find((f) => /确定性完整性哨兵 \d+\/\d+ 通过/.test(f.message));
  assert.ok(archInfo && deadInfo && ratchetInfo && tripwireInfo, JSON.stringify(infos.map((i) => i.message)));
  for (const info of [archInfo, deadInfo, ratchetInfo, tripwireInfo]) {
    const nums = (info.message.match(/\d+/g) ?? []).map(Number);
    assert.ok(nums.some((n) => n > 0), `样本分母必须 > 0：${info.message}`);
  }
  assert.ok(covered.size >= 4);
});
