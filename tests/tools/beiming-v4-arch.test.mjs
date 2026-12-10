import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint, Linter } from 'eslint';
import beimingV4ArchPlugin from '../../tools/eslint-rules/beiming-v4-arch.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_REL = 'tools/eslint-rules/no-source-kind-switch-baseline.json';
const BASELINE_ABS = path.join(ROOT, BASELINE_REL);

function lintSnippet(code, ruleOptions = [], filename = 'core/kernel/sample.mjs', cwd = ROOT) {
  const linter = new Linter({ cwd });
  return linter.verify(
    code,
    [
      {
        files: ['**/*.mjs', '**/*.js'],
        languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
        plugins: { beiming: beimingV4ArchPlugin },
        rules: {
          'beiming/no-source-kind-switch': ruleOptions.length ? ['error', ...ruleOptions] : 'error',
        },
      },
    ],
    filename,
  );
}

test('no-source-kind-switch 精准拦截 source === / !== / switch / card.kind / livesIn.includes("source:")', () => {
  const bad = [
    "export function a(source, shot, card) {",
    "  if (source === 'three') return 1;",
    "  if (shot.source !== 'blender') return 2;",
    "  if ('pathtrace' === shot.sourceKind) return 3;",
    "  switch (source) { case 'core': return 4; case 'webgpu': return 5; case 'page': return 6; case 'legacy-page': return 7; default: break; }",
    "  if (card.kind === 'camera') return 8;",
    "  if (card.livesIn.includes('source:blender')) return 9;",
    '  return 0;',
    '}',
  ].join('\n');

  const msgs = lintSnippet(bad);
  assert.equal(msgs.length, 9, JSON.stringify(msgs, null, 2));
  assert.ok(msgs.every(m => m.ruleId === 'beiming/no-source-kind-switch'));

  for (const expr of [
    "shot?.source === 'three'", "card?.kind === 'camera'", "state?.data.source === 'page'",
    "['other', 'page'].includes(shot?.source)",
  ]) {
    assert.equal(lintSnippet(expr).length, 1, expr);
  }
  assert.equal(lintSnippet("switch (shot?.source) { case 'three': break; }").length, 1);
  const clean = [
    'export function ok(adapter, entry, ctx) {',
    "  if (adapter.capabilities.supportsRt) return 1;",
    "  if (ctx.source === 'cli') return 2;",
    "  if (entry.kind === 'info') return 3;",
    "  if (entry.tags.includes('v4')) return 4;",
    '  return 0;',
    '}',
  ].join('\n');
  assert.deepEqual(lintSnippet(clean), []);
});

test('基线只减不增 ratchet：超基线报错、基线过期（登记 > 实际）也报错', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-arch-ratchet-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baselinePath = path.join(dir, 'baseline.json');
  fs.writeFileSync(
    baselinePath,
    JSON.stringify({ schemaVersion: 1, files: { 'beiming/legacy.mjs': 1 } }, null, 2),
  );
  const filePath = path.join(dir, 'beiming', 'legacy.mjs');
  const opts = [{ baselineFile: 'baseline.json', repoRoot: dir }];

  // 恰好等于基线（1 === 1）-> 0 错误
  assert.deepEqual(lintSnippet("export const x = (source) => source === 'three';\n", opts, filePath, dir), []);

  // 超基线（2 > 1）-> 报新增违规
  const exceeded = lintSnippet(
    "export const x = (source) => source === 'three' || source === 'blender';\n",
    opts,
    filePath,
    dir,
  );
  assert.deepEqual(exceeded.map(m => m.messageId), ['baselineExceeded']);

  // 基线过期（0 < 1）-> 强制要求缩减基线
  const stale = lintSnippet('export const x = () => true;\n', opts, filePath, dir);
  assert.equal(stale.length, 1, JSON.stringify(stale));
  assert.match(stale[0].message, /冻结基线.*缩减基线/);
});

test('真实仓库核验：core/** 零错误，beiming/** 冻结基线只减不增且与真实扫描一致', async () => {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_ABS, 'utf8'));
  assert.ok(baseline && typeof baseline.files === 'object');
  for (const [file, allowed] of Object.entries(baseline.files)) {
    assert.ok(
      typeof allowed === 'number' && Number.isInteger(allowed) && allowed >= 0,
      `基线条目 ${file} 必须是 0 或正整数`,
    );
  }

  const eslint = new ESLint({ cwd: ROOT });
  const rule = 'beiming/no-source-kind-switch';
  const sample = "export const dispatch = shot => shot.source === 'three';";
  for (const [filePath, options] of [
    ['core/foundation/sample.mjs', [2]],
    ['beiming/sample.mjs', [2, { baselineFile: BASELINE_REL, repoRoot: ROOT }]],
  ]) {
    assert.deepEqual((await eslint.calculateConfigForFile(filePath)).rules[rule], options);
    const [result] = await eslint.lintText(sample, { filePath });
    assert.deepEqual(result.messages.filter(m => m.ruleId === rule).map(m => m.severity), [2]);
    assert.equal((await eslint.calculateConfigForFile(filePath.replace('.mjs', '.test.mjs'))).rules[rule], undefined);
  }
  const coreResults = await eslint.lintFiles(['core/**/*.{js,mjs,cjs}']);
  const coreErrors = coreResults.flatMap(r =>
    r.messages.filter(m => m.severity === 2).map(m => `${path.relative(ROOT, r.filePath)}:${m.line} [${m.ruleId}] ${m.message}`),
  );
  assert.deepEqual(coreErrors, [], `core/** ESLint 必须 0 错误：\n${coreErrors.join('\n')}`);

  const beimingResults = await eslint.lintFiles(['beiming/**/*.{js,mjs,cjs}']);
  const ruleErrors = beimingResults.flatMap(r =>
    r.messages
      .filter(m => m.ruleId === 'beiming/no-source-kind-switch')
      .map(m => `${path.relative(ROOT, r.filePath)}:${m.line} ${m.message}`),
  );
  assert.deepEqual(ruleErrors, [], `beiming/** 基线存在新增或过期条目：\n${ruleErrors.join('\n')}`);
});
