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

test('Python 扫描前置跳过非发版包，同时保留独立包 Python 架构导入检查', (t) => {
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

test('release-oss 拦截 core 与 packages 发版路径中的 packages/raea 字面量引用，放行同前缀目录', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-raea-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const badCore = 'core/backends/leak.mjs';
  const badAudio = 'packages/audio/leak.mjs';
  const badFile = 'core/backends/leak-file.mjs';
  const badWin = 'core/backends/leak-win.mjs';
  const badYaml = 'core/backends/leak.yaml';
  const badYamlComma = 'core/backends/leak-comma.yaml';
  const badYamlColon = 'core/backends/leak-colon.yaml';
  const compactFlow = 'core/backends/compact.yaml';
  const bareComma = 'core/backends/comma.yaml';
  const safeYaml = 'core/backends/siblings.yaml';
  const safeSibling = 'core/backends/raea-tools-ref.mjs';
  const cleanCore = 'core/kernel/clean.mjs';
  const raeaPath = ['packages', 'raea'].join('/');
  const references = {
    'core/backends/list.yaml': `sources: [${raeaPath},artist's-assets]`,
    'core/backends/map.yaml': `sources: {a: ${raeaPath},b:"x"}`,
    'core/backends/call.mjs': `run(${raeaPath},k="v")`,
    'core/backends/paths.yaml': `sources: "${raeaPath},packages/audio"`,
    'core/backends/relative.yaml': `sources: "${raeaPath},../other"`,
    'core/backends/query.mjs': `import("${raeaPath}?raw")`,
    'core/backends/fragment.yaml': `source: ${raeaPath}#readme`,
    'core/backends/angle.yaml': `<${raeaPath}>`,
    'core/backends/tag.yaml': `${raeaPath}</code>`,
  };
  writeFixtures(root, {
    ...references,
    [cleanCore]: 'export const ok = 1;\n',
    [badCore]: `export const dir = '${raeaPath}';\n`,
    [badAudio]: `export const src = '${raeaPath}/src';\n`,
    [badFile]: `export const mod = '${raeaPath}/x.mjs';\n`,
    [badWin]: `export const win = '${raeaPath}\\\\x.mjs';\n`,
    [badYaml]: `sources: [${raeaPath}]\n`,
    [badYamlComma]: `sources: [${raeaPath}, packages/audio]\n`,
    [compactFlow]: `sources: [${raeaPath},packages/audio]\n`,
    [bareComma]: `sources: ${raeaPath},\n`,
    [safeYaml]: ['模型/file', '+tools/file', ',tools/file'].map((suffix) => `- "${raeaPath}${suffix}"`).join('\n'),
    [badYamlColon]: `${raeaPath}: enabled\n`,
    [safeSibling]: `export const tools = '${raeaPath}-tools';\nexport const toolFile = '${raeaPath}-tools/x.mjs';\nexport const v2 = '${raeaPath}_v2';\nexport const n2 = '${raeaPath}2';\nexport const size = "./${raeaPath},tools/file".length;\n`,
    'packages/raea/internal.mjs': `export const selfDir = '${raeaPath}';\n`,
  });
  const result = checkArchitecture(root, { releaseOss: true, python: false });
  assert.ok(result.problems.some((p) => p.file === badCore && p.rule === 'oss-fsl-boundary'));
  assert.ok(result.problems.some((p) => p.file === badAudio && p.rule === 'oss-fsl-boundary'));
  assert.ok(result.problems.some((p) => p.file === badFile && p.rule === 'oss-fsl-boundary'));
  assert.ok(result.problems.some((p) => p.file === badWin && p.rule === 'oss-fsl-boundary'));
  assert.ok(result.problems.some((p) => p.file === badYaml && p.rule === 'oss-fsl-boundary'));
  assert.ok(result.problems.some((p) => p.file === badYamlComma && p.rule === 'oss-fsl-boundary'));
  assert.ok(result.problems.some((p) => p.file === badYamlColon && p.rule === 'oss-fsl-boundary'));
  for (const file of [compactFlow, bareComma, ...Object.keys(references)]) assert.ok(result.problems.some((p) => p.file === file && p.rule === 'oss-fsl-boundary'), file);
  assert.ok(!result.problems.some((p) => p.file === safeYaml));
  assert.ok(!result.problems.some((p) => p.file === safeSibling));
  assert.ok(!result.problems.some((p) => p.file === cleanCore));
  assert.ok(!result.problems.some((p) => p.file === 'packages/raea/internal.mjs'));
});

for (const [name, references, expected] of [
  ['引号内的仓库路径列表', [
    'packages/raea,core/kernel', 'packages/raea,docs/rights', 'packages/raea,beiming/kernel',
    'packages/raea,engine/render', 'packages/raea,routes/a-webgl', 'packages/raea,tests/native',
    'packages/raea,tools/file', 'packages/raea,assets/new', 'packages/raea, packages/audio', 'packages/raea , docs/rights',
    'core/kernel,packages/raea,docs/rights', 'packages/raea-ext/dir (1)/a+b.mjs,packages/raea/a b.mjs',
    'packages/raea/a b.mjs', 'packages/raea,../other', 'packages/raea,/other',
    'packages/raea,tools/shared (1).mjs',
  ], true],
  ['引号内的同前缀兄弟路径', [
    'packages/raea-plus/foo bar (1).mjs', 'packages/raea-ext/dir (1)/a+b.mjs',
    'packages/raea,local/dir (1)/a+b.mjs', 'packages/raea (local)/a+b.mjs',
    './packages/raea,local/图 像+1.mjs', 'packages/raea,local/a (b).mjs,docs/rights',
    'packages/raea,tools/sibling (1)+.mjs',
    'packages/raea,tools/sibling (1)+.mjs,docs/rights', 'packages/raea,tools/foo,bar.mjs',
  ], false],
]) {
  test(`release-oss ${name}`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'beiming-quoted-paths-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const directory of ['core', 'docs', 'beiming', 'engine', 'routes', 'tests', 'tools', 'assets']) {
      mkdirSync(join(root, directory));
    }
    writeFixtures(root, {
      'packages/raea,tools/sibling (1)+.mjs': '',
      'packages/raea,tools/foo,bar.mjs': '',
      'packages/raea,tools/shared (1).mjs': '',
      'tools/shared (1).mjs': '',
    });
    const fixtures = Object.fromEntries(references.map((value, index) => [
      `core/kernel/ref-${index}.yaml`, `---\nsource: "${value}"\n`,
    ]));
    writeFixtures(root, fixtures);
    const { problems } = checkArchitecture(root, { releaseOss: true, python: false });
    const findings = problems.filter((problem) => problem.rule === 'oss-fsl-boundary');
    assert.deepEqual(findings.map(({ file }) => fixtures[file]).sort(), expected ? Object.values(fixtures).sort() : []);
    for (const finding of findings) assert.match(finding.message, /第 2 行/);
  });
}

test('researchCitation 兼容紧凑与带空白 JSON 且仍拦截多余内网域名或 FSL 引用', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-citation-compact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const research = 'packages/forma/research';
  const softwareSchema = `${research}/schemas/software.schema.json`;
  const papersSchema = `${research}/schemas/papers.schema.json`;
  const ragScript = `${research}/rag/build_rag.py`;
  const softwareId = JSON.parse(readFileSync(new URL(`../../${softwareSchema}`, import.meta.url), 'utf8')).$id;
  const papersId = JSON.parse(readFileSync(new URL(`../../${papersSchema}`, import.meta.url), 'utf8')).$id;
  const fslId = `${'FSL'}-1.1-MIT`;

  writeFixtures(root, {
    [softwareSchema]: JSON.stringify({ $id: softwareId }),
    [papersSchema]: JSON.stringify({ $id: papersId }),
    [ragScript]: `META = {"license":"${fslId}"}\n`,
  });
  const clean = checkArchitecture(root, { releaseOss: true, python: false });
  const ossProblems = clean.problems.filter((p) => p.rule.startsWith('oss-'));
  assert.deepEqual(ossProblems, []);

  // 紧凑 JSON 中新增第二个内网域名字段必须报 oss-private-ip 并标出第 1 行
  writeFileSync(join(root, softwareSchema), JSON.stringify({ $id: softwareId, host: softwareId }));
  const dupHost = checkArchitecture(root, { releaseOss: true, python: false });
  assert.ok(dupHost.problems.some((p) => p.file === softwareSchema && p.rule === 'oss-private-ip' && /第 1 行/.test(p.message)));

  // 紧凑 Python 字典中出现第二处 FSL 引用必须报 oss-fsl-boundary 并标出第 2 行
  writeFileSync(join(root, softwareSchema), JSON.stringify({ $id: softwareId }));
  writeFileSync(join(root, ragScript), `META = {"license":"${fslId}"}\nEXTRA = "${fslId}"\n`);
  const dupFsl = checkArchitecture(root, { releaseOss: true, python: false });
  assert.ok(dupFsl.problems.some((p) => p.file === ragScript && p.rule === 'oss-fsl-boundary' && /第 2 行/.test(p.message)));
});

test('真实仓库 packages/forma 与 core 在 release-oss 下零违规', () => {
  const result = checkArchitecture(REPO_ROOT, { releaseOss: true });
  assert.equal(result.ok, true, JSON.stringify(result.problems, null, 2));
  assert.ok(result.scannedFiles > 0, '真实仓库扫描文件数应大于 0');
});
