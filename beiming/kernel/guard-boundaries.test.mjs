import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkArchitecture } from './guard.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function writeFixtures(root, fixtures) {
  for (const [file, text] of Object.entries(fixtures)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

test('独立包保留通用架构检查，研究资料逐项扫描发版边界', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-boundaries-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const research = 'packages/forma/research';
  const schema = `${research}/schemas/software.schema.json`;
  const script = 'packages/forma/module.mjs';
  const { $id } = JSON.parse(readFileSync(new URL(`../../${schema}`, import.meta.url), 'utf8'));
  writeFixtures(root, {
    [schema]: JSON.stringify({ $id }, null, 2),
    [`${research}/extra.json`]: JSON.stringify({ path: '/home/example/private' }),
    [script]: "import '../../engine/legacy.mjs'; loadRepoModule('legacy'); export const temp = (f) => `${f}.tmp`;",
    'engine/legacy.mjs': '',
    'packages/raea/local.py': 'raise ValueError()',
  });
  const check = () => checkArchitecture(root, { releaseOss: true, python: false });
  const { problems, scannedFiles } = check();
  assert.equal(scannedFiles, 2);
  assert.ok(!problems.some((p) => p.file === schema));
  for (const [file, rule] of [
    [`${research}/extra.json`, 'oss-host-path'],
    [script, 'no-legacy-import'],
    [script, 'no-dynamic-bypass'],
    [script, 'no-fixed-tmp'],
  ]) {
    assert.ok(problems.some((p) => p.file === file && p.rule === rule), `${file} ${rule}`);
  }
  writeFileSync(join(root, schema), JSON.stringify({ $id, host: $id }, null, 2));
  assert.ok(check().problems.some((p) => p.file === schema && p.rule === 'oss-private-ip' && /第 3 行/.test(p.message)));
});

test('Python 扫描前置跳过仓内原生运行时包，同时保留独立包 Python 架构导入检查', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-py-boundaries-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const formaPy = 'packages/forma/tool.py';
  const raeaPy = 'packages/raea/local.py';
  writeFixtures(root, {
    'engine/legacy.py': 'VALUE = 1\n',
    [formaPy]: 'from engine import legacy\n',
    [raeaPy]: 'from engine import legacy\n',
  });
  const result = checkArchitecture(root, { releaseOss: false });
  assert.equal(result.scannedFiles, 2);
  assert.ok(result.problems.some((p) => p.file === formaPy && p.rule === 'no-legacy-import'));
  assert.ok(!result.problems.some((p) => p.file === raeaPy));
});

test('researchCitation 兼容紧凑与带空白 JSON 且仍拦截多余内网域名', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-citation-compact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const research = 'packages/forma/research';
  const softwareSchema = `${research}/schemas/software.schema.json`;
  const papersSchema = `${research}/schemas/papers.schema.json`;
  const softwareId = JSON.parse(readFileSync(new URL(`../../${softwareSchema}`, import.meta.url), 'utf8')).$id;
  const papersId = JSON.parse(readFileSync(new URL(`../../${papersSchema}`, import.meta.url), 'utf8')).$id;

  writeFixtures(root, {
    [softwareSchema]: JSON.stringify({ $id: softwareId }),
    [papersSchema]: JSON.stringify({ $id: papersId }),
  });
  const clean = checkArchitecture(root, { releaseOss: true, python: false });
  const ossProblems = clean.problems.filter((p) => p.rule.startsWith('oss-'));
  assert.deepEqual(ossProblems, []);

  // 紧凑 JSON 中新增第二个内网域名字段必须报 oss-private-ip 并标出第 1 行
  writeFileSync(join(root, softwareSchema), JSON.stringify({ $id: softwareId, host: softwareId }));
  const dupHost = checkArchitecture(root, { releaseOss: true, python: false });
  assert.ok(dupHost.problems.some((p) => p.file === softwareSchema && p.rule === 'oss-private-ip' && /第 1 行/.test(p.message)));
});

test('决定 D23：旧目录仅放行 core/foundation、core/verify、core/backends/webgpu，其余反向引用与叶子目录逆向依赖仍拦截', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-decision-a-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFixtures(root, {
    'core/foundation/util.mjs': 'export const util = 1;\n',
    'core/verify/meter.mjs': 'export const meter = 1;\n',
    'core/backends/webgpu/sample.mjs': 'export const host = 1;\n',
    'core/backends/blender/sample.mjs': 'export const bake = 1;\n',
    'core/api/sample.mjs': 'export const cli = 1;\n',
    'core/kernel/sample.mjs': 'export const time = 1;\n',
    'beiming/api/public.mjs': 'export const pub = 1;\n',
    'tools/helper.mjs': 'export const helper = 1;\n',
    // 放行：三个内核叶子目录各一条
    'tools/allow-foundation.mjs': "import '../core/foundation/util.mjs';\n",
    'engine/allow-verify.mjs': "import '../core/verify/meter.mjs';\n",
    'engine/allow-webgpu.mjs': "import '../core/backends/webgpu/sample.mjs';\n",
    // 拦截：旧目录引 beiming/、core/api、core/backends/blender、core/kernel，以及叶子目录反引旧目录/上层
    'tools/deny-beiming.mjs': "import '../beiming/api/public.mjs';\n",
    'engine/deny-core-api.mjs': "import '../core/api/sample.mjs';\n",
    'tools/deny-core-blender.mjs': "import '../core/backends/blender/sample.mjs';\n",
    'engine/deny-core-kernel.mjs': "import '../core/kernel/sample.mjs';\n",
    'core/foundation/deny-tools.mjs': "import '../../tools/helper.mjs';\n",
    'core/foundation/deny-upper.mjs': "import '../kernel/sample.mjs';\n",
    'core/backends/webgpu/deny-upper.mjs': "import '../../api/sample.mjs';\n",
    'core/verify/deny-upper.mjs': "import '../api/sample.mjs';\n",
  });
  const { problems } = checkArchitecture(root, { releaseOss: false, python: false });
  const has = (file, rule) => problems.some((p) => p.file === file && p.rule === rule);
  for (const allowed of ['tools/allow-foundation.mjs', 'engine/allow-verify.mjs', 'engine/allow-webgpu.mjs']) {
    assert.equal(has(allowed, 'no-reverse-import'), false, `${allowed} 应被决定 D23 放行`);
  }
  for (const [file, rule] of [
    ['tools/deny-beiming.mjs', 'no-reverse-import'],
    ['engine/deny-core-api.mjs', 'no-reverse-import'],
    ['tools/deny-core-blender.mjs', 'no-reverse-import'],
    ['engine/deny-core-kernel.mjs', 'no-reverse-import'],
    ['core/foundation/deny-tools.mjs', 'no-legacy-import'],
    ['core/foundation/deny-upper.mjs', 'dag-layer'],
    ['core/backends/webgpu/deny-upper.mjs', 'dag-layer'],
    ['core/verify/deny-upper.mjs', 'dag-layer'],
  ]) {
    assert.equal(has(file, rule), true, `${file} 必须触发 ${rule}`);
  }
});

test('真实仓库 packages/forma 与 core 在 release-oss 下零违规', () => {
  const result = checkArchitecture(REPO_ROOT, { releaseOss: true });
  assert.equal(result.ok, true, JSON.stringify(result.problems, null, 2));
  assert.ok(result.scannedFiles > 0, '真实仓库扫描文件数应大于 0');
});
