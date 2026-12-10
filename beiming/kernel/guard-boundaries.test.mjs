import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkArchitecture } from './guard.mjs';

test('独立包保留通用架构检查，研究资料逐项扫描发版边界', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-boundaries-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const research = 'packages/forma/research';
  const schema = `${research}/schemas/software.schema.json`;
  const script = 'packages/forma/module.mjs';
  const { $id } = JSON.parse(readFileSync(new URL(`../../${schema}`, import.meta.url), 'utf8'));
  const fixtures = {
    [schema]: JSON.stringify({ $id }, null, 2),
    [`${research}/extra.json`]: JSON.stringify({ path: '/home/example/private' }),
    [script]: "import '../../engine/legacy.mjs'; loadRepoModule('legacy'); export const temp = (f) => `${f}.tmp`;",
    'engine/legacy.mjs': '',
    'packages/raea/local.py': 'raise ValueError()',
  };
  for (const [file, text] of Object.entries(fixtures)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const check = () => checkArchitecture(root, { releaseOss: true, python: false });
  const { problems, scannedFiles } = check();
  assert.equal(scannedFiles, 2);
  assert.ok(!problems.some(p => p.file === schema));
  for (const [file, rule] of [[`${research}/extra.json`, 'oss-host-path'], [script, 'no-legacy-import'],
    [script, 'no-dynamic-bypass'], [script, 'no-fixed-tmp']]) {
    assert.ok(problems.some(p => p.file === file && p.rule === rule), `${file} ${rule}`);
  }
  writeFileSync(join(root, schema), JSON.stringify({ $id, host: $id }, null, 2));
  assert.ok(check().problems.some(p => p.file === schema && p.rule === 'oss-private-ip' && /第 3 行/.test(p.message)));
});
